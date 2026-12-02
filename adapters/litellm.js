/**
 * LiteLLM 网关适配器（公司 AI 网关这类 OpenAI 兼容代理）。
 *
 * 两条路：
 * 1. 首选 GET /key/info —— 一次拿到 spend / max_budget / budget_duration。
 *    但虚拟 key 常被限制只能走 LLM 路由，会返回 403（"Virtual key is not allowed to call this route"）。
 * 2. 退化：发一次极小的 chat 请求，从响应头读
 *    x-litellm-key-spend / x-litellm-key-max-budget / x-litellm-response-cost。
 *    成本 1e-5 量级；模型要挨个试，因为虚拟 key 往往只放行子集。
 */
import { detectMode } from '../lib/classify.js'
import { fetchJson } from '../lib/http.js'
import { maskKey, resolveApiKey } from '../lib/keys.js'
import {
  monthKey,
  nextBusinessDayStart,
  nextMonthStart,
  periodUsage,
  recordSample,
  startOfBusinessDay,
  startOfMonth,
  sumDailyTotals,
} from '../lib/ledger.js'
import { failResult, missingKeyResult, okResult, toNumber } from '../lib/result.js'
import { money, moneyShort } from '../lib/render.js'

export const type = 'litellm'

const UNLIMITED_THRESHOLD = 1e5
const MAX_PROBE_ATTEMPTS = 4

function normalizeInfo(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const info = raw.info !== null && typeof raw.info === 'object' ? raw.info : raw
  if (info.spend === undefined && info.max_budget === undefined) return null
  return {
    spend: toNumber(info.spend),
    maxBudget: toNumber(info.max_budget),
    budgetDuration: typeof info.budget_duration === 'string' ? info.budget_duration : undefined,
    budgetResetAt: typeof info.budget_reset_at === 'string' ? info.budget_reset_at : undefined,
    keyAlias: typeof info.key_alias === 'string' ? info.key_alias : undefined,
    models: Array.isArray(info.models) ? info.models : undefined,
  }
}

/**
 * 组装预算快照。
 *
 * LiteLLM 的 spend / max_budget 固定按 USD 记账，但网关实际可能按人民币结算，
 * 所以这里支持「展示币种 + 折算率」：数字按 `rate` 换算，同时保留原生的 USD 值，
 * 渲染层可以写成「¥21.36（US$2.97 × 7.20）」，避免把记账单位当成账单币种。
 */
export function buildBudget({
  spend,
  maxBudget,
  currency = 'USD',
  rate = 1,
  budgetDuration,
  budgetResetAt,
  keyAlias,
}) {
  const factor = Number(rate) > 0 ? Number(rate) : 1
  const display = typeof currency === 'string' && currency !== '' ? currency : 'USD'
  const scale = (value) => (value === undefined ? undefined : value * factor)
  const unlimited = maxBudget === undefined || maxBudget >= UNLIMITED_THRESHOLD
  const amount = scale(spend)
  const limit = scale(maxBudget)
  const remaining = amount !== undefined && limit !== undefined ? Math.max(0, limit - amount) : undefined
  // 只有真的折算了才附原生值：rate=1 时金额就是记账原值（如人民币记账网关），别画蛇添足「(US$x × 1)」。
  const converted = factor !== 1
  return {
    kind: 'budget',
    currency: display,
    amount,
    limit,
    remaining,
    unlimited,
    budgetDuration,
    budgetResetAt,
    keyAlias,
    rate: factor,
    // 换算过就带上原始值，报告里能对得上网关自己的数字。
    native: converted ? { currency: 'USD', amount: spend, limit: maxBudget } : undefined,
  }
}

/** 展示币种与折算率：网关按 USD 记账，人民币结算时用 rate 折一次。 */
export function currencyOptions(account) {
  const currency = typeof account?.currency === 'string' && account.currency !== '' ? account.currency : 'USD'
  const rate = Number(account?.rate)
  return { currency, rate: Number.isFinite(rate) && rate > 0 ? rate : 1 }
}

/**
 * 网关只回「累计花费」，没有按日/按月口径。额度本身来自账户配置（网关侧是人工设的
 * 150/月、20/日，接口里查不到），用量按 spendScope 分三种口径：
 *
 * - 'day'    网关每天重置计数器：日额度 = 计数读数本身；月额度 = 每个业务日最后一次
 *            计数之和（同一天取最大值，计数回退时别抹成 0）。
 * - 'month'  网关按月重置计数器：累计值就是本月已用，不需要估算。
 * - 未配     纯累计值：日/月用量都靠本地台账增量，基线不全显示「—」。
 *
 * carryOver = { month: "YYYY-MM", amount }：把插件启用前已花掉的钱补进指定月份，
 * 月额度 = 台账实测 + carryOver；跨月自动失效。面板的「修正」写的就是它。
 */

/** 'day' / 'month' 之外的值（含未配）都按纯累计值处理。 */
export function spendScopeOf(account) {
  const scope = account?.spendScope
  return scope === 'day' || scope === 'month' ? scope : 'lifetime'
}

/** 生效中的 carryOver 金额；未配置、月份对不上（跨月）或数值非法都算 0。 */
export function carryOverFor(account, now = Date.now()) {
  const carry = account?.carryOver
  if (carry === null || typeof carry !== 'object') return 0
  const amount = Number(carry.amount)
  if (!Number.isFinite(amount)) return 0
  if (String(carry.month ?? '') !== monthKey(now)) return 0
  return amount
}

/** 业务日边界由 dayStartHour 决定（网关每天 08:00 刷新就配 8）。 */
export function dayStartHourOf(account) {
  const hour = toNumber(account?.dayStartHour)
  return hour === undefined ? 0 : Math.min(23, Math.max(0, Math.trunc(hour)))
}

/**
 * 台账实测的本月用量（不含 carryOver），口径跟 spendScope 走。
 * @returns {{used?: number, truncated: boolean}} used undefined = 没有可用基线
 */
export function measuredMonthly(account, samples, { now = Date.now() } = {}) {
  const ledger = Array.isArray(samples) ? samples : []
  const scope = spendScopeOf(account)
  if (scope === 'month') {
    // 计数器按月重置：本月最后一次读数就是实测值
    const within = ledger
      .filter((sample) => Number.isFinite(sample?.t) && Number.isFinite(sample?.spend))
      .filter((sample) => sample.t >= startOfMonth(now) && sample.t <= now)
    if (within.length === 0) return { used: undefined, truncated: true }
    return { used: Math.max(...within.map((sample) => sample.spend)), truncated: false }
  }
  if (scope === 'day') {
    const { total } = sumDailyTotals(ledger, { now, dayStartHour: dayStartHourOf(account) })
    return { used: total, truncated: total === undefined }
  }
  return periodUsage(ledger, { since: startOfMonth(now), now })
}

export function limitWindows(account, spend, { now = Date.now(), path, samples } = {}) {
  const limits = account?.limits
  if (limits === null || typeof limits !== 'object') return { windows: [], warnings: [] }
  const daily = toNumber(limits.daily)
  const monthly = toNumber(limits.monthly)
  if (daily === undefined && monthly === undefined) return { windows: [], warnings: [] }
  if (!Number.isFinite(spend)) return { windows: [], warnings: [] }

  const { currency } = currencyOptions(account)
  const scope = spendScopeOf(account)
  const dayStartHour = dayStartHourOf(account)
  const ledger = samples ?? recordSample(account.id, { spend, at: now, ...(path === undefined ? {} : { path }) })
  const carryOver = carryOverFor(account, now)
  const windows = []
  const warnings = []

  const add = (label, limit, usage, resetAt, note) => {
    const used = usage.used
    windows.push({
      label,
      // 拿不到用量时留 undefined，让渲染层显示「—」，不要用 0 冒充。
      used,
      limit,
      percent: used === undefined || limit <= 0 ? undefined : Math.min(100, Math.max(0, (used / limit) * 100)),
      unitLabel: '',
      summary: used === undefined
        ? `— / ${money(limit, currency, 2)}`
        : `${moneyShort(used, currency)} / ${money(limit, currency, 2)}`,
      resetAt,
    })
    if (usage.truncated && note !== undefined) warnings.push(note)
  }

  if (daily !== undefined) {
    if (scope === 'day') {
      // 计数器每天重置：当前读数就是本业务日的已用，不需要台账。
      add('日额度', daily, { used: spend, truncated: false }, nextBusinessDayStart(now, dayStartHour))
    } else {
      // 日粒度接口没有：只能靠本地采样，没有完整基线时显示「—」，不拿 0 冒充。
      const usage = periodUsage(ledger, { since: startOfBusinessDay(now, dayStartHour), now })
      add(
        '日额度',
        daily,
        { used: usage.truncated ? undefined : usage.used, truncated: usage.truncated },
        nextBusinessDayStart(now, dayStartHour),
        '日额度没有接口口径：从本地采样累积，跨过一个完整业务日后才有完整值',
      )
    }
  }
  if (monthly !== undefined) {
    if (scope === 'month') {
      add('月额度', monthly, { used: spend, truncated: false }, nextMonthStart(now))
    } else {
      const measured = measuredMonthly(account, ledger, { now })
      // 基线不完整且没有 carryOver 补录时宁可显示「—」，不拿残缺增量冒充。
      const used = measured.truncated && carryOver === 0
        ? undefined
        : (measured.used ?? 0) + carryOver
      add(
        '月额度',
        monthly,
        { used, truncated: measured.truncated && carryOver === 0 },
        nextMonthStart(now),
        '月额度统计不完整：本插件启用前已发生的消耗不计入',
      )
      if (carryOver !== 0) {
        warnings.push(`已补录 ${moneyShort(carryOver, currency)}（carryOver，仅 ${monthKey(now)} 生效）`)
      }
    }
  }
  return { windows, warnings }
}

/** 候选模型：显式 probeModel → DSH 配置里的 models → 网关 /v1/models 的顺序。 */
export function probeCandidates(account, apiModels = []) {
  const explicit = typeof account?.probeModel === 'string' && account.probeModel !== '' ? [account.probeModel] : []
  const declared = Array.isArray(account?.models) ? account.models : []
  const merged = [...explicit, ...declared, ...apiModels]
  const unique = [...new Set(merged.filter((model) => typeof model === 'string' && model !== ''))]
  return unique.slice(0, MAX_PROBE_ATTEMPTS + 2)
}

function isModelRejected(response) {
  if (response.status !== 400 && response.status !== 403 && response.status !== 404) return false
  return /model_not_allowed|not allowed to access|does not exist|no available channel/i.test(
    String(response.text ?? ''),
  )
}

async function listModels(base, headers, { request, timeoutMs }) {
  try {
    const response = await request(`${base}/v1/models`, { headers, timeoutMs })
    const list = response?.json?.data
    return Array.isArray(list) ? list.map((item) => item?.id).filter((id) => typeof id === 'string') : []
  } catch {
    return []
  }
}

/** 路线 2：探测 chat，读 x-litellm-* 头。 */
async function probeViaChat(account, base, headers, { request, timeoutMs, warnings, statePath }) {
  const apiModels = await listModels(base, headers, { request, timeoutMs })
  const candidates = probeCandidates({ ...account, models: [...(account?.models ?? []), ...apiModels] }, [])
  if (candidates.length === 0) {
    return failResult({
      code: 'no-model',
      message: '拿不到可用模型，无法探测预算头；请在配置里指定 probeModel',
      meta: { endpoint: base },
      warnings,
    })
  }

  let last
  for (const model of candidates) {
    let probe
    try {
      probe = await request(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 1,
          stream: false,
        }),
        timeoutMs: Math.max(timeoutMs, 30000),
      })
    } catch (error) {
      return failResult({
        code: error?.code ?? 'network-error',
        message: `探测请求失败：${error?.message ?? String(error)}`,
        meta: { endpoint: base },
        warnings,
      })
    }

    if (probe.ok) {
      const spend = toNumber(probe.headers['x-litellm-key-spend'])
      const maxBudget = toNumber(probe.headers['x-litellm-key-max-budget'])
      if (spend === undefined && maxBudget === undefined) {
        return failResult({
          code: 'no-quota-headers',
          message: '网关响应头里没有 x-litellm-key-spend / x-litellm-key-max-budget',
          meta: { endpoint: base, status: probe.status, model },
          warnings,
        })
      }
      const balance = buildBudget({ spend, maxBudget, ...currencyOptions(account) })
      const detected = detectMode({ type, headers: probe.headers, status: probe.status })
      if (balance.unlimited) warnings.push('网关未设置有效预算上限（max_budget 缺失或接近无穷大）')
      warnings.push(`通过 chat 探测（模型 ${model}）读取，该次成本 ${probe.headers['x-litellm-response-cost'] ?? '未知'}`)
      const limits = limitWindows(account, balance.amount, statePath === undefined ? {} : { path: statePath })
      warnings.push(...limits.warnings)
      return okResult({
        ...detected,
        balance,
        windows: limits.windows,
        warnings,
        meta: { endpoint: base, route: 'chat-headers', status: probe.status, latencyMs: probe.latencyMs },
      })
    }

    last = { model, status: probe.status, text: String(probe.text ?? '').slice(0, 160) }
    if (!isModelRejected(probe)) break
    warnings.push(`模型 ${model} 不被该 key 放行（HTTP ${probe.status}），换下一个`)
  }

  return failResult({
    code: 'probe-failed',
    message: `探测请求返回 HTTP ${last?.status ?? 'n/a'}：${last?.text ?? ''}`,
    meta: { endpoint: base, model: last?.model },
    warnings,
  })
}

export async function query(account, { timeoutMs = 15000, request = fetchJson, statePath } = {}) {
  const base = String(account?.baseURL ?? '').replace(/\/+$/, '')
  const { key, source } = resolveApiKey(account)
  // 网关没有通用的「用量控制台」地址，只有配置里写了才给详情链接。
  const meta = {
    endpoint: base,
    keyMask: maskKey(key),
    keySource: source,
    usageUrl: typeof account?.usageUrl === 'string' && account.usageUrl !== '' ? account.usageUrl : undefined,
  }
  if (base === '') {
    return failResult({ code: 'config', message: 'litellm 类型必须配置 baseURL', meta })
  }
  if (key === undefined) return missingKeyResult(account, meta)

  const headers = { authorization: `Bearer ${key}`, 'x-api-key': key, accept: 'application/json' }
  const warnings = []

  // 路线 1：管理路由。虚拟 key 常常是「直接超时」而不是快速 403，所以给短超时，
  // 免得一次 /quota 被这个试探拖慢十几秒。
  let managementStatus
  try {
    const response = await request(`${base}/key/info`, { headers, timeoutMs: Math.min(timeoutMs, 5000) })
    managementStatus = response.status
    meta.latencyMs = response.latencyMs
    if (response.ok) {
      const parsed = normalizeInfo(response.json)
      if (parsed !== null) {
        const detected = detectMode({ type, payload: response.json, headers: response.headers })
        const balance = buildBudget({ ...parsed, ...currencyOptions(account) })
        if (balance.unlimited) warnings.push('网关未设置有效预算上限（max_budget 缺失或接近无穷大）')
        const limits = limitWindows(account, balance.amount, statePath === undefined ? {} : { path: statePath })
        warnings.push(...limits.warnings)
        return okResult({
          ...detected,
          balance,
          windows: limits.windows,
          warnings,
          meta: { ...meta, route: 'key/info', status: response.status },
        })
      }
    }
  } catch (error) {
    warnings.push(`管理路由不可用：${error?.message ?? String(error)}`)
  }

  // 路线 2：探测一次 chat，读 x-litellm-* 头
  if (account?.probe === false) {
    return failResult({
      code: 'forbidden',
      message: `管理路由不可用（HTTP ${managementStatus ?? 'n/a'}），且已关闭探测（probe: false）`,
      meta,
      warnings,
    })
  }
  if (managementStatus !== undefined) {
    warnings.push(`/key/info 不可用（HTTP ${managementStatus}），改用 chat 响应头估算`)
  }

  const probed = await probeViaChat(account, base, headers, { request, timeoutMs, warnings, statePath })
  // probeViaChat 直接往 warnings 里追加，这里只做去重合并，避免同一条提示出现两遍。
  return {
    ...probed,
    meta: { ...meta, ...probed.meta },
    warnings: [...new Set(probed.warnings ?? [])],
  }
}
