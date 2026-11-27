/**
 * ChatGPT Plus/Pro（Codex 套餐）适配器。
 *
 * ChatGPT 订阅没有公开 API，但 Codex 客户端自己用的是一个内部接口：
 *   GET https://chatgpt.com/backend-api/wham/usage
 *   Authorization: Bearer <access_token>
 *   chatgpt-account-id: <account_id>
 * 返回 plan_type 与两个速率窗口（5 小时 / 7 天）的 used_percent、reset_at。
 *
 * 登录态来自 Codex CLI 的 ~/.codex/auth.json（auth_mode = "chatgpt"），
 * 不是 OpenAI 的 API key；token 过期就重新 `codex login`。
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { fetchJson } from '../lib/http.js'
import { clampPercent, failResult, okResult, toNumber } from '../lib/result.js'

export const type = 'chatgpt'

const DEFAULT_ORIGIN = 'https://chatgpt.com'

export function codexAuthPath() {
  return join(homedir(), '.codex', 'auth.json')
}

/** 读 Codex 的 ChatGPT 登录态；不是 chatgpt 模式就返回 undefined。 */
export function readCodexAuth({ path = codexAuthPath() } = {}) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed?.auth_mode !== 'chatgpt') return undefined
    const accessToken = parsed?.tokens?.access_token
    if (typeof accessToken !== 'string' || accessToken === '') return undefined
    return {
      accessToken,
      accountId: typeof parsed?.tokens?.account_id === 'string' ? parsed.tokens.account_id : undefined,
    }
  } catch {
    return undefined
  }
}

/** 窗口秒数 → 人话标签：18000s → 5 小时，604800s → 周。 */
export function windowLabel(seconds) {
  const value = toNumber(seconds)
  if (value === undefined || value <= 0) return '用量窗口'
  if (value >= 7 * 24 * 3600) return '周窗口'
  if (value >= 24 * 3600) return `${Math.round(value / 86400)} 天窗口`
  return `${Math.round(value / 3600)} 小时窗口`
}

/** plan_type: plus / pro / … → 展示名。 */
export function planName(planType) {
  if (typeof planType !== 'string' || planType === '') return 'ChatGPT'
  const known = { plus: 'ChatGPT Plus', pro: 'ChatGPT Pro', free: 'ChatGPT 免费版', team: 'ChatGPT Team' }
  return known[planType.toLowerCase()] ?? `ChatGPT ${planType}`
}

/**
 * 两个窗口只有百分比，没有绝对值；所以 counts 列写「剩余 X%」，进度条用同一百分比。
 */
export function buildWindows(rateLimit) {
  const windows = []
  const add = (window) => {
    if (window === null || typeof window !== 'object') return
    const percent = clampPercent(window.used_percent)
    const remaining = percent === undefined ? undefined : Math.max(0, 100 - percent)
    windows.push({
      label: windowLabel(window.limit_window_seconds),
      percent,
      summary: remaining === undefined ? '—' : `剩余 ${Math.round(remaining)}%`,
      resetAt: Number.isFinite(Number(window.reset_at)) ? Number(window.reset_at) * 1000 : undefined,
    })
  }
  add(rateLimit?.primary_window)
  add(rateLimit?.secondary_window)
  return windows
}

/** 重置卡：status=available 才有意义，带发放与到期时间。 */
export function parseResetCredits(payload) {
  const list = Array.isArray(payload?.credits) ? payload.credits : []
  return list
    .filter((credit) => credit?.status === undefined || credit.status === 'available')
    .map((credit) => ({
      id: typeof credit.id === 'string' ? credit.id : undefined,
      title: typeof credit.title === 'string' ? credit.title : '重置卡',
      grantedAt: Number.isFinite(Date.parse(credit.granted_at)) ? Date.parse(credit.granted_at) : undefined,
      expiresAt: Number.isFinite(Date.parse(credit.expires_at)) ? Date.parse(credit.expires_at) : undefined,
    }))
}

/** 重置卡是独立接口；拿不到就当没有，不影响主卡。 */
async function loadResetCredits(origin, headers, { request, timeoutMs }) {
  try {
    const response = await request(`${origin}/backend-api/wham/rate-limit-reset-credits`, { headers, timeoutMs })
    if (response.ok !== true) return []
    return parseResetCredits(response.json)
  } catch {
    return []
  }
}

export async function query(account, options = {}) {
  const { timeoutMs = 15000, request = fetchJson } = options
  // 显式传 auth（传 null 表示「当作没登录」，测试用）；否则读 Codex 登录态。
  const credentials = 'auth' in options
    ? options.auth
    : account?.authToken !== undefined
      ? { accessToken: account.authToken }
      : readCodexAuth(account?.authPath === undefined ? {} : { path: account.authPath })
  const origin = String(account?.baseURL ?? DEFAULT_ORIGIN).replace(/\/+$/, '')
  const meta = { endpoint: origin, keyMask: 'Codex 登录态', keySource: 'codex-login' }

  if (credentials === undefined || typeof credentials.accessToken !== 'string') {
    return failResult({
      code: 'not-signed-in',
      message: '没找到 Codex 的 ChatGPT 登录态（~/.codex/auth.json），先运行 `codex login`',
      meta,
    })
  }

  const headers = {
    authorization: `Bearer ${credentials.accessToken}`,
    accept: 'application/json',
  }
  if (credentials.accountId !== undefined) headers['chatgpt-account-id'] = credentials.accountId

  let response
  try {
    response = await request(`${origin}/backend-api/wham/usage`, { headers, timeoutMs })
  } catch (error) {
    return failResult({
      code: error?.code ?? 'network-error',
      message: `用量接口请求失败：${error?.message ?? String(error)}`,
      meta,
    })
  }

  meta.status = response.status
  meta.latencyMs = response.latencyMs
  if (response.status === 401 || response.status === 403) {
    return failResult({
      code: 'auth',
      message: 'ChatGPT 登录态失效或过期，运行 `codex login` 重新登录后重试',
      meta,
    })
  }
  if (!response.ok) {
    return failResult({
      code: 'http',
      message: `用量接口返回 HTTP ${response.status}：${String(response.text ?? '').slice(0, 160)}`,
      meta,
    })
  }

  const body = response.json ?? {}
  const rateLimit = body.rate_limit ?? {}
  const windows = buildWindows(rateLimit)
  if (windows.length === 0) {
    return failResult({ code: 'empty', message: '接口没有返回速率窗口', meta })
  }

  // 重置卡单独一个接口，带 granted_at / expires_at；失败不影响主卡。
  const credits = await loadResetCredits(origin, headers, { request, timeoutMs })

  const warnings = []
  if (rateLimit.limit_reached === true || body.rate_limit_reached_type) warnings.push('当前已用满，需要等窗口重置')
  const expiringSoon = credits.filter((credit) => credit.expiresAt !== undefined && credit.expiresAt - Date.now() <= 72 * 3600 * 1000)
  if (expiringSoon.length > 0) warnings.push(`有 ${expiringSoon.length} 张重置卡 3 天内到期`)

  return okResult({
    mode: 'coding-plan',
    confidence: 0.95,
    reason: '订阅制速率窗口（5 小时 / 周），不是按量计费',
    plan: {
      name: planName(body.plan_type),
      tier: typeof body.plan_type === 'string' ? body.plan_type : undefined,
    },
    windows,
    credits,
    warnings,
    meta,
  })
}
