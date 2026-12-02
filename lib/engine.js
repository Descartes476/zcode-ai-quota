/**
 * 查询引擎：把 dsh-ai-quota 的 host 侧逻辑（账户解析 / 查询编排 / 快照维护 / 月额度修正）
 * 收敛成无宿主依赖的纯模块，给 MCP server 用。
 *
 * 配置来源：
 * - config.json 的 accounts 数组（可选；显式声明优先）；
 * - 自动发现（环境变量 / 凭证库 refs / ~/.dsh/profiles 的 providers 段 / 登录态）；
 * - 覆盖项：DSH 老文件作底 + 本机 overrides.json 优先（见 lib/overrides.js）。
 */
import { readFileSync } from 'node:fs'
import { createCache } from './cache.js'
import { adapterTypes } from '../adapters/index.js'
import { measuredMonthly } from '../adapters/litellm.js'
import { discoverAccounts } from './discover.js'
import { accountFingerprint, isSnapshotFresh } from './fingerprint.js'
import { monthKey, readState } from './ledger.js'
import { readCredentialRefs } from './keys.js'
import { applyOverrides, readOverrides, writeOverrides } from './overrides.js'
import { configPath } from './paths.js'
import { mergeSnapshotAccount, readSnapshot, writeSnapshot } from './snapshot.js'
import { parseTimeOfDay, nextOccurrence, catchUpDue } from './schedule.js'
import { queryAll } from './query.js'
import { money, moneyShort, renderReport } from './render.js'

export const DEFAULTS = Object.freeze({
  cacheTtlMs: 300000,
  timeoutMs: 15000,
  autoDiscover: true,
  accounts: [],
})

function clampInt(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

function optionalPath(value) {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** config.json 是可选的显式账户清单；坏文件静默当没配。 */
export function readConfigFile({ path = configPath() } = {}) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function normalizeConfig(config = {}) {
  const raw = config !== null && typeof config === 'object' ? config : {}
  const accounts = Array.isArray(raw.accounts)
    ? raw.accounts.filter((account) => account !== null && typeof account === 'object' && typeof account.type === 'string')
    : []
  return {
    cacheTtlMs: clampInt(raw.cacheTtlMs, DEFAULTS.cacheTtlMs, 1000, 24 * 3600 * 1000),
    timeoutMs: clampInt(raw.timeoutMs, DEFAULTS.timeoutMs, 1000, 120000),
    autoDiscover: raw.autoDiscover !== false,
    accounts,
    // 仅测试/多实例场景需要改；默认落在 <ZCODE_PLUGIN_DATA>/ai-quota/ 下。
    snapshotPath: optionalPath(raw.snapshotPath),
    overridesPath: optionalPath(raw.overridesPath),
    statePath: optionalPath(raw.statePath),
  }
}

/** `/quota 网关 refresh` → { terms: ['网关'], refresh: true } */
export function parseInput(rawInput) {
  const tokens = String(rawInput ?? '')
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token !== '')
  const refresh = tokens.some((token) => token === 'refresh' || token === '--refresh')
  return { terms: tokens.filter((token) => token !== 'refresh' && token !== '--refresh'), refresh }
}

export function matchesAccount(account, terms) {
  if (terms.length === 0) return true
  const haystack = [account.id, account.type, account.label, account.apiKeyEnv]
    .filter((value) => typeof value === 'string')
    .join(' ')
    .toLowerCase()
  return terms.some((term) => haystack.includes(term.toLowerCase()))
}

/** 配置里的 accounts 优先，自动发现补齐，最后套上覆盖项（legacy 作底、本机优先）。 */
export function resolveAccounts(options, deps = {}) {
  const refs = deps.refs ?? readCredentialRefs()
  const overrides = deps.overrides ?? readOverrides()
  const declaredIds = new Set(options.accounts.map((account) => account.id))
  const discovered = options.autoDiscover ? discoverAccounts({ config: options.accounts, refs }) : []
  const merged = [
    ...options.accounts,
    ...discovered.filter((account) => !declaredIds.has(account.id)),
  ].map((account, index) => ({
    ...account,
    id: typeof account.id === 'string' && account.id !== '' ? account.id : `account-${index + 1}`,
  }))
  return applyOverrides(merged, overrides)
}

/** 快照里的账户配置已过期时的占位：不展示旧口径窗口，逼一次刷新。 */
function staleConfigPlaceholder(account, previous) {
  const fingerprint = accountFingerprint(account)
  return {
    id: account.id,
    label: typeof account.label === 'string' && account.label !== '' ? account.label : account.id,
    type: account.type,
    ok: false,
    mode: 'unknown',
    confidence: 0,
    reason: '配置已变更',
    balance: null,
    windows: [],
    plan: null,
    credits: [],
    warnings: [],
    error: {
      code: 'config-changed',
      message: '账户配置与上次查询时不同（额度口径/币种/carryOver/凭证），点刷新重新查询',
    },
    configHash: fingerprint,
    ...(previous?.usageUrl !== undefined ? { usageUrl: previous.usageUrl } : {}),
  }
}

/** 面板/HTTP 共用的快照结构。 */
export function summarize(results) {
  return {
    generatedAt: Date.now(),
    okCount: results.filter((result) => result.ok).length,
    accounts: results.map((result) => ({
      id: result.id,
      label: result.label,
      type: result.type,
      ok: result.ok,
      mode: result.mode,
      confidence: result.confidence,
      reason: result.reason,
      balance: result.balance,
      windows: result.windows,
      plan: result.plan,
      credits: result.credits ?? [],
      error: result.error,
      warnings: result.warnings,
      owner: result.meta?.owner,
      usageUrl: result.meta?.usageUrl,
      fetchedAt: result.fetchedAt,
      cached: result.cached === true,
      configHash: result.configHash,
    })),
  }
}

/** 自动查询只覆盖允许自动的账户；手动账户沿用上次快照，没查过给「未查询」占位。 */
export function buildMergedSnapshot(accounts, freshAccounts, options, deps = {}) {
  const saved = deps.saved ?? readSnapshot(options.snapshotPath === undefined ? {} : { path: options.snapshotPath })
  const freshById = new Map(freshAccounts.map((account) => [account.id, account]))
  const savedById = new Map((saved?.accounts ?? []).map((account) => [account.id, account]))
  const merged = accounts.map((account) => {
    if (freshById.has(account.id)) return freshById.get(account.id)
    const previous = savedById.get(account.id)
    if (previous !== undefined) {
      // 快照是旧口径时代的（配置指纹对不上）→ 不给面板看旧窗口。
      if (isSnapshotFresh(previous, account)) return previous
      return staleConfigPlaceholder(account, previous)
    }
    return {
      id: account.id,
      label: typeof account.label === 'string' && account.label !== '' ? account.label : account.id,
      type: account.type,
      ok: false,
      mode: 'unknown',
      confidence: 0,
      reason: '未查询',
      balance: null,
      windows: [],
      plan: null,
      credits: [],
      warnings: [],
      error: { code: 'not-queried', message: '未自动查询（记为手动），点右侧 ↻ 或「全部查询」' },
    }
  })
  return {
    ok: true,
    generatedAt: Date.now(),
    okCount: merged.filter((account) => account.ok).length,
    accounts: merged,
    autoQueried: freshAccounts.map((account) => account.id),
  }
}

/** 「月额度」窗口按修正后的金额立即改写 used / percent / summary（历史采样不动）。 */
export function patchMonthlyWindow(accountPayload, monthly, account, now = Date.now()) {
  const windows = Array.isArray(accountPayload?.windows) ? accountPayload.windows : []
  const currency = typeof account?.currency === 'string' && account.currency !== '' ? account.currency : 'USD'
  let patched = false
  const next = windows.map((item) => {
    if (item?.label !== '月额度') return item
    const limit = Number(item.limit)
    if (!Number.isFinite(limit) || limit <= 0) return item
    patched = true
    return {
      ...item,
      used: monthly,
      percent: Math.min(100, Math.max(0, (monthly / limit) * 100)),
      summary: `${moneyShort(monthly, currency)} / ${money(limit, currency, 2)}`,
      resetAt: item.resetAt,
      patchedAt: now,
    }
  })
  return patched ? { ...accountPayload, windows: next } : accountPayload
}

/**
 * 月额度手动修正：carryOver = 目标月额度 − 台账实测值，写回本机覆盖项
 * （accounts[id].carryOver = { month, amount }，只对本月生效）；历史采样不动。
 */
export function correctMonthly(account, monthly, { now = Date.now(), statePath: ledgerPath, overridesPath: overridesFile } = {}) {
  const amount = Number(monthly)
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('monthly 必须是正数（单位与账户展示币种一致）')
  }
  const state = readState(ledgerPath === undefined ? {} : { path: ledgerPath })
  const samples = Array.isArray(state?.accounts?.[account.id]?.samples) ? state.accounts[account.id].samples : []
  const measured = measuredMonthly(account, samples, { now })
  const measuredUsed = measured.used ?? 0
  const carryOver = Math.round((amount - measuredUsed) * 1e6) / 1e6
  writeOverrides(
    { [account.id]: { carryOver: { month: monthKey(now), amount: carryOver } } },
    overridesFile === undefined ? {} : { path: overridesFile },
  )
  return { carryOver, month: monthKey(now), measuredUsed }
}

/**
 * 创建引擎实例：cache、快照串行锁、查询/刷新/修正的完整实现 + 每日定时抓取。
 * deps.request 可注入自定义请求函数（测试用），不传则由适配器走默认 HTTP。
 */
export function createEngine(config = {}, deps = {}) {
  const options = normalizeConfig(config)
  const request = deps.request
  const requestOption = request === undefined ? {} : { request }
  const cache = createCache(options.cacheTtlMs)
  const overridesOptions = options.overridesPath === undefined ? {} : { path: options.overridesPath }
  const snapshotOptions = options.snapshotPath === undefined ? {} : { path: options.snapshotPath }
  const localOverrides = () => readOverrides(overridesOptions)
  const resolve = () => resolveAccounts(options, { overrides: localOverrides() })

  // 面板会并发发起 N 个单卡查询，每个都要读-改-写同一个快照文件；串行化避免互相覆盖。
  let snapshotChain = Promise.resolve()
  const withSnapshotLock = (task) => {
    snapshotChain = snapshotChain.then(task, task)
    return snapshotChain
  }

  const mergeAccount = (accountPayload) =>
    withSnapshotLock(() => mergeSnapshotAccount(accountPayload, snapshotOptions))

  const report = async ({ terms = [], refresh = false } = {}) => {
    const accounts = resolve()
    if (accounts.length === 0) {
      return {
        ok: false,
        text: [
          '没有找到可查询的 provider。',
          `支持的类型：${adapterTypes().join(' / ')}`,
          '配置方式：往 <ZCODE_PLUGIN_DATA>/ai-quota/config.json 里加 accounts，或设置 DEEPSEEK_API_KEY / ZAI_CODING_CN_API_KEY 等环境变量。',
        ].join('\n'),
      }
    }
    const selected = accounts.filter((account) => matchesAccount(account, terms))
    if (selected.length === 0) {
      return {
        ok: false,
        text: `没有匹配「${terms.join(' ')}」的 provider。可选：${accounts.map((account) => account.id).join(', ')}`,
      }
    }
    const results = await queryAll(selected, { cache, refresh, timeoutMs: options.timeoutMs, statePath: options.statePath , ...requestOption })
    return { ok: true, text: renderReport(results), results }
  }

  const snapshot = () => {
    const accounts = resolve()
    const saved = readSnapshot(snapshotOptions)
    let payload = saved ?? { generatedAt: null, okCount: 0, accounts: [] }
    if (saved !== undefined) {
      // 快照里的账户按当前配置指纹校验：旧口径数据（改过 rate/spendScope/carryOver/
      // 换 key 等）不返回旧窗口，换成「配置已变更」占位——面板与直查口径保持一致。
      const byId = new Map(accounts.map((account) => [account.id, account]))
      const checked = saved.accounts.map((item) => {
        const current = byId.get(item.id)
        if (current === undefined) return item
        return isSnapshotFresh(item, current) ? item : staleConfigPlaceholder(current, item)
      })
      payload = { ...saved, accounts: checked, okCount: checked.filter((item) => item.ok).length }
    }
    return {
      ok: true,
      ...payload,
      known: accounts.map((account) => ({
        id: account.id,
        label: account.label,
        type: account.type,
        manualOnly: account.manualOnly === true,
      })),
      cached: saved !== undefined,
    }
  }

  const refreshOne = async (id) => {
    const account = resolve().find((item) => item.id === id)
    if (account === undefined) {
      const error = new Error(`未知 provider：${id}`)
      error.code = 'not-found'
      throw error
    }
    const [result] = await queryAll([account], { cache, refresh: true, timeoutMs: options.timeoutMs, statePath: options.statePath , ...requestOption })
    const accountPayload = summarize([result]).accounts[0]
    await mergeAccount(accountPayload)
    return accountPayload
  }

  const refreshAll = async () => {
    const results = await queryAll(resolve(), { cache, refresh: true, timeoutMs: options.timeoutMs, statePath: options.statePath , ...requestOption })
    const payload = { ok: true, ...summarize(results) }
    await withSnapshotLock(() => writeSnapshot(payload, snapshotOptions))
    return payload
  }

  const autoRefresh = async () => {
    const accounts = resolve()
    const fresh = await queryAll(
      accounts.filter((account) => account.manualOnly !== true),
      { cache, refresh: true, timeoutMs: options.timeoutMs, statePath: options.statePath , ...requestOption },
    )
    const payload = buildMergedSnapshot(accounts, summarize(fresh).accounts, options)
    await withSnapshotLock(() => writeSnapshot(payload, snapshotOptions))
    return payload
  }

  const correct = async (id, monthly) => {
    const account = resolve().find((item) => item.id === id)
    if (account === undefined) {
      const error = new Error(`未知 provider：${id}`)
      error.code = 'not-found'
      throw error
    }
    const correction = correctMonthly(account, monthly, {
      ...(options.statePath === undefined ? {} : { statePath: options.statePath }),
      ...(options.overridesPath === undefined ? {} : { overridesPath: options.overridesPath }),
    })
    // 快照里该账户的月额度立即改成新值，面板不用等下一次查询。
    const saved = readSnapshot(snapshotOptions)
    const savedAccount = (saved?.accounts ?? []).find((item) => item.id === account.id)
    let accountPayload = null
    if (savedAccount !== undefined) {
      accountPayload = patchMonthlyWindow(savedAccount, Number(monthly), account)
      await mergeAccount(accountPayload)
    }
    return { ...correction, account: accountPayload }
  }

  // —— 每日定时抓取（captureAt）：到点自动查一次并并入快照台账 ——
  const captureState = new Map() // accountId -> 最近一次抓取成功的时间
  const captureTimers = new Map()

  const captureOne = async (account) => {
    const [result] = await queryAll([account], { cache, refresh: true, timeoutMs: options.timeoutMs, statePath: options.statePath , ...requestOption })
    const payload = summarize([result]).accounts[0]
    await mergeAccount(payload)
    captureState.set(account.id, Date.now())
    return payload
  }

  const scheduleCapture = (account) => {
    const previous = captureTimers.get(account.id)
    if (previous !== undefined) clearTimeout(previous)
    const at = nextOccurrence(account.captureAt)
    if (at === undefined) return
    const timer = setTimeout(() => {
      captureOne(account)
        .catch(() => { /* 抓取失败不打扰宿主，明天再到点重试 */ })
        .finally(() => scheduleCapture(account))
    }, Math.max(250, at - Date.now()))
    // 定时器不阻止宿主进程退出：抓取是锦上添花，不是常驻理由。
    timer.unref?.()
    captureTimers.set(account.id, timer)
  }

  const startCaptures = () => {
    let scheduled
    try {
      scheduled = resolve()
    } catch {
      scheduled = []
    }
    for (const account of scheduled) {
      if (parseTimeOfDay(account.captureAt) === undefined) continue
      const hour = Number(account.dayStartHour)
      // 启动补抓：错过了最近一次 captureAt、且业务日还没重置，就立刻补一次。
      if (
        catchUpDue({
          captureAt: account.captureAt,
          dayStartHour: Number.isFinite(hour) ? Math.trunc(hour) : 0,
          now: Date.now(),
          lastCapturedAt: captureState.get(account.id),
        })
      ) {
        captureOne(account).catch(() => {})
      }
      scheduleCapture(account)
    }
  }

  return {
    options,
    cache,
    resolve,
    report,
    snapshot,
    refreshOne,
    refreshAll,
    autoRefresh,
    correct,
    startCaptures,
    // 测试钩子
    _captureState: captureState,
  }
}
