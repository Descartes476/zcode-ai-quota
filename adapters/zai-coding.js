/**
 * Z.ai / 智谱 GLM Coding Plan 适配器。
 *
 * 两个端点都不在公开 API 文档里，是订阅管理页自己在用（实测 API key 与 OAuth 都能过）：
 *   GET /api/monitor/usage/quota/limit  → 5 小时 / 日（或周）窗口用量
 *   GET /api/biz/subscription/list      → 套餐名、周期、续订时间
 * 这正是「能自动识别 coding plan」的样板：有滚动窗口 = 订阅制，而不是余额。
 */
import { detectMode, windowLabel as labelForWindow } from '../lib/classify.js'
import { fetchJson } from '../lib/http.js'
import { maskKey, resolveApiKey } from '../lib/keys.js'
import { clampPercent, failResult, missingKeyResult, okResult, toNumber } from '../lib/result.js'

export const type = 'zai-coding'

const DEFAULT_BASE = 'https://open.bigmodel.cn'

function keyHint(apiKeyEnv) {
  return typeof apiKeyEnv === 'string' ? `（${apiKeyEnv}）` : ''
}

/** CREDIT_LIMIT=学分、TOKENS_LIMIT=token、TIME_LIMIT=次数。 */
function quantityUnit(limitType) {
  if (limitType === 'TIME_LIMIT') return '次'
  if (limitType === 'TOKENS_LIMIT') return 'token'
  return '学分'
}

export function buildWindows(limits) {
  const windows = []
  for (const limit of limits) {
    const total = toNumber(limit.usage)
    const used = toNumber(limit.currentValue) ?? 0
    const remaining = toNumber(limit.remaining) ?? (total === undefined ? undefined : Math.max(0, total - used))
    const percent =
      clampPercent(limit.percentage) ??
      (total !== undefined && total > 0 ? Math.min(100, Math.max(0, (used / total) * 100)) : undefined)
    const unit = toNumber(limit.unit)
    const count = toNumber(limit.number)
    // 单位含义见 classify.js：3=小时、6=周。别把 number 当成「天数」。
    const label = unit !== undefined && count !== undefined ? labelForWindow(unit, count) : '额度窗口'
    windows.push({
      label,
      kind: limit.type,
      used,
      limit: total,
      remaining,
      percent,
      unitLabel: quantityUnit(limit.type),
      resetAt: toNumber(limit.nextResetTime),
    })
  }
  // 窗口从宽到窄：先看大周期余量，再看短周期。
  return windows.sort((a, b) => (b.limit ?? 0) - (a.limit ?? 0))
}

export function buildPlan(subscriptions, level) {
  if (!Array.isArray(subscriptions) || subscriptions.length === 0) return null
  const active = subscriptions.find((item) => item?.status === 'VALID') ?? subscriptions[0]
  if (active === null || typeof active !== 'object') return null
  return {
    name: typeof active.productName === 'string' ? active.productName : undefined,
    tier: typeof level === 'string' ? level : undefined,
    cycle: typeof active.billingCycle === 'string' ? active.billingCycle : undefined,
    status: typeof active.status === 'string' ? active.status : undefined,
    renewAt: typeof active.nextRenewTime === 'string' ? active.nextRenewTime : undefined,
  }
}

export async function query(account, { timeoutMs = 15000, request = fetchJson } = {}) {
  const base = String(account?.baseURL ?? DEFAULT_BASE).replace(/\/+$/, '')
  const { key, source } = resolveApiKey(account)
  const meta = {
    endpoint: base,
    keyMask: maskKey(key),
    keySource: source,
    // 详情页：优先用配置里的，否则给对应站点的控制台入口。
    usageUrl: typeof account?.usageUrl === 'string' && account.usageUrl !== ''
      ? account.usageUrl
      : base.includes('bigmodel.cn')
        ? 'https://open.bigmodel.cn/console'
        : 'https://z.ai',
  }
  if (key === undefined) return missingKeyResult(account, meta)

  const headers = { authorization: `Bearer ${key}`, accept: 'application/json' }
  const [quotaOutcome, subsOutcome] = await Promise.allSettled([
    request(`${base}/api/monitor/usage/quota/limit`, { headers, timeoutMs }),
    request(`${base}/api/biz/subscription/list`, { headers, timeoutMs }),
  ])

  if (quotaOutcome.status === 'rejected') {
    return failResult({
      code: quotaOutcome.reason?.code ?? 'network-error',
      message: `额度接口请求失败：${quotaOutcome.reason?.message ?? String(quotaOutcome.reason)}`,
      meta,
    })
  }

  const quota = quotaOutcome.value
  meta.status = quota.status
  meta.latencyMs = quota.latencyMs

  if (quota.status === 401 || quota.status === 403) {
    return failResult({
      code: 'auth',
      message: `凭证被拒绝（HTTP ${quota.status}），检查 API key 是否有效${keyHint(account?.apiKeyEnv)}`,
      meta,
    })
  }
  if (!quota.ok) {
    return failResult({
      code: 'http',
      message: `额度接口返回 HTTP ${quota.status}：${String(quota.text ?? '').slice(0, 160)}`,
      meta,
    })
  }

  const body = quota.json ?? {}
  if (body.success === false) {
    const message = String(body.msg ?? body.message ?? '接口返回 success=false')
    return failResult({
      code: 'no-plan',
      message: `该 key 未绑定可用的 GLM Coding 套餐：${message}`,
      meta,
    })
  }

  const limits = body.data?.limits ?? []
  const windows = buildWindows(Array.isArray(limits) ? limits : [])
  const subscriptions =
    subsOutcome.status === 'fulfilled' && subsOutcome.value?.ok ? subsOutcome.value.json?.data : []
  const plan = buildPlan(subscriptions, body.data?.level)

  if (windows.length === 0) {
    return failResult({
      code: 'empty',
      message: '额度接口返回正常，但没有配额窗口（可能套餐已过期或未生效）',
      meta,
    })
  }

  const detected = detectMode({ type, payload: body, status: quota.status })
  const warnings = []
  if (plan === null) warnings.push('未能读到套餐信息（subscription/list 不可用），仅展示配额窗口')

  return okResult({
    ...detected,
    windows,
    plan,
    meta,
    warnings,
  })
}
