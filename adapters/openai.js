/**
 * OpenAI 组织级用量适配器。
 *
 * 现实：OpenAI **没有**「还剩多少额度」的接口，也没有组织级限额端点；
 * 能拿到的是 Admin API 的费用/用量报表：
 *   GET /v1/organization/costs?start_time=…&bucket_width=1d   → 每天的金额（USD）
 *   GET /v1/organization/usage/completions?…                  → 每天的 token（本适配器暂不取）
 *
 * 因此这里输出的是「花了多少」，不是「还剩多少」。想显示额度，
 * 就在 accounts / ~/.dsh/ai-quota.json 里给 limits（单位：美元）。
 *
 * 权限要求：必须是组织 **Admin key**（sk-admin-…），普通项目 key 会 401/403。
 */
import { nextDayStart, nextMonthStart, startOfDay, startOfMonth } from '../lib/ledger.js'
import { fetchJson } from '../lib/http.js'
import { maskKey, resolveApiKey } from '../lib/keys.js'
import { failResult, missingKeyResult, okResult, toNumber } from '../lib/result.js'
import { money, moneyShort } from '../lib/render.js'

export const type = 'openai'

const DEFAULT_BASE = 'https://api.openai.com'

/** 汇总 costs 接口的所有桶：按币种累加（通常只有一种）。 */
export function sumCosts(payload, { now = Date.now() } = {}) {
  const buckets = Array.isArray(payload?.data) ? payload.data : []
  const totals = new Map()
  let todayAmount = 0
  const dayStartSeconds = Math.floor(startOfDay(now) / 1000)
  for (const bucket of buckets) {
    for (const result of Array.isArray(bucket?.results) ? bucket.results : []) {
      const value = toNumber(result?.amount?.value)
      if (value === undefined) continue
      const currency = String(result?.amount?.currency ?? 'usd').toUpperCase()
      totals.set(currency, (totals.get(currency) ?? 0) + value)
      if (toNumber(bucket.start_time) !== undefined && bucket.start_time >= dayStartSeconds) {
        todayAmount += value
      }
    }
  }
  return { totals, todayAmount, currency: [...totals.keys()][0] }
}

function windowsFromLimits(account, totals, todayAmount, now) {
  const currency = typeof account?.currency === 'string' ? account.currency.toUpperCase() : 'USD'
  const limits = account?.limits !== null && typeof account?.limits === 'object' ? account.limits : undefined
  const total = totals.get(currency) ?? 0
  const windows = []
  const warnings = []

  if (limits === undefined) {
    windows.push({
      label: '本月花费',
      used: total,
      limit: undefined,
      percent: undefined,
      unitLabel: '',
      summary: money(total, currency, 2),
    })
    return { windows, warnings }
  }

  const add = (label, limit, used, resetAt) => {
    const value = toNumber(limit)
    if (value === undefined) return
    windows.push({
      label,
      used,
      limit: value,
      percent: value > 0 ? Math.min(100, Math.max(0, (used / value) * 100)) : undefined,
      unitLabel: '',
      summary: `${moneyShort(used, currency)} / ${money(value, currency, 2)}`,
      resetAt,
    })
  }

  add('日额度', limits.daily, todayAmount, nextDayStart(now))
  add('月额度', limits.monthly, total, nextMonthStart(now))
  if (windows.length === 0) warnings.push('limits 配置里没有可用的 daily / monthly 数字')
  return { windows, warnings }
}

export async function query(account, { timeoutMs = 15000, request = fetchJson, now = Date.now() } = {}) {
  const base = String(account?.baseURL ?? DEFAULT_BASE).replace(/\/+$/, '')
  const { key, source } = resolveApiKey(account)
  const meta = {
    endpoint: base,
    keyMask: maskKey(key),
    keySource: source,
    usageUrl: typeof account?.usageUrl === 'string' && account.usageUrl !== ''
      ? account.usageUrl
      : 'https://platform.openai.com/usage',
  }
  if (key === undefined) {
    const result = missingKeyResult(account, meta)
    result.error.message += '（OpenAI 需要组织 Admin key，形如 sk-admin-…）'
    return result
  }

  const startTime = Math.floor(startOfMonth(now) / 1000)
  const url = `${base}/v1/organization/costs?start_time=${startTime}&bucket_width=1d&limit=32`
  let response
  try {
    response = await request(url, {
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      timeoutMs,
    })
  } catch (error) {
    return failResult({
      code: error?.code ?? 'network-error',
      message: `费用接口请求失败：${error?.message ?? String(error)}`,
      meta,
    })
  }

  meta.status = response.status
  meta.latencyMs = response.latencyMs

  if (response.status === 401 || response.status === 403) {
    return failResult({
      code: 'auth',
      message: `凭证无权访问组织费用接口（HTTP ${response.status}）——需要组织 Admin key（sk-admin-…），普通项目 key 不行`,
      meta,
    })
  }
  if (!response.ok) {
    return failResult({
      code: 'http',
      message: `费用接口返回 HTTP ${response.status}：${String(response.text ?? '').slice(0, 160)}`,
      meta,
    })
  }

  const { totals, todayAmount } = sumCosts(response.json, { now })
  if (totals.size === 0) {
    return okResult({
      mode: 'metered',
      confidence: 0.85,
      reason: '组织费用接口返回空桶（本期还没有产生费用）',
      balance: null,
      windows: [],
      warnings: ['本月还没有费用记录'],
      meta,
    })
  }

  const { windows, warnings } = windowsFromLimits(account, totals, todayAmount, now)
  return okResult({
    mode: 'metered',
    confidence: 0.92,
    reason: '组织费用接口按天返回金额，属于计量计费（OpenAI 没有余额/额度接口）',
    balance: null,
    windows,
    warnings,
    meta,
  })
}
