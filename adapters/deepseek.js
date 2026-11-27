/**
 * DeepSeek 官方 API：GET /user/balance。
 * 返回预付余额（含赠送金与充值金），是典型的「计量·预付」形态。
 */
import { detectMode } from '../lib/classify.js'
import { fetchJson } from '../lib/http.js'
import { maskKey, resolveApiKey } from '../lib/keys.js'
import { failResult, missingKeyResult, okResult, toNumber } from '../lib/result.js'

export const type = 'deepseek'

const DEFAULT_BASE = 'https://api.deepseek.com'

/** CNY 优先，否则取第一条；没有余额条目返回 null。 */
export function pickBalanceInfo(balanceInfos) {
  if (!Array.isArray(balanceInfos) || balanceInfos.length === 0) return null
  return balanceInfos.find((item) => item?.currency === 'CNY') ?? balanceInfos[0]
}

export async function query(account, { timeoutMs = 15000, request = fetchJson } = {}) {
  const base = String(account?.baseURL ?? DEFAULT_BASE).replace(/\/+$/, '')
  const { key, source } = resolveApiKey(account)
  const meta = {
    endpoint: base,
    keyMask: maskKey(key),
    keySource: source,
    usageUrl: typeof account?.usageUrl === 'string' && account.usageUrl !== ''
      ? account.usageUrl
      : 'https://platform.deepseek.com/usage',
  }
  if (key === undefined) return missingKeyResult(account, meta)

  let response
  try {
    response = await request(`${base}/user/balance`, {
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      timeoutMs,
    })
  } catch (error) {
    return failResult({
      code: error?.code ?? 'network-error',
      message: `余额接口请求失败：${error?.message ?? String(error)}`,
      meta,
    })
  }

  meta.status = response.status
  meta.latencyMs = response.latencyMs

  if (response.status === 401 || response.status === 403) {
    return failResult({ code: 'auth', message: `凭证被拒绝（HTTP ${response.status}）`, meta })
  }
  if (!response.ok) {
    return failResult({
      code: 'http',
      message: `余额接口返回 HTTP ${response.status}：${String(response.text ?? '').slice(0, 160)}`,
      meta,
    })
  }

  const body = response.json ?? {}
  const info = pickBalanceInfo(body.balance_infos)
  if (info === null) {
    return failResult({ code: 'empty', message: '余额接口没有返回 balance_infos', meta })
  }

  const detected = detectMode({ type, payload: body, status: response.status })
  const warnings = []
  if (body.is_available === false) warnings.push('账户余额不足，API 调用会失败')

  return okResult({
    ...detected,
    balance: {
      kind: 'prepaid',
      currency: typeof info.currency === 'string' ? info.currency : undefined,
      amount: toNumber(info.total_balance),
      granted: toNumber(info.granted_balance),
      toppedUp: toNumber(info.topped_up_balance),
      available: body.is_available !== false,
    },
    warnings,
    meta,
  })
}
