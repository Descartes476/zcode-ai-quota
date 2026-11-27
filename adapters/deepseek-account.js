/**
 * DeepSeek 账号（DSH 登录态）适配器。
 *
 * 不需要 API key：DSH 登录 platform.deepseek.com 之后，凭证库里存了一条
 *   deepseek-account-platform/default  →  { kind: grant, payload: { token, issuer } }
 * 这就是 DSH 自己请求平台接口用的凭据（请求头 `x-dsh-auth-token`），
 * 和公开 API 的 `Authorization: Bearer sk-...` 是两套东西。
 *
 * 端点（DSH 主进程里同样在用）：
 *   GET {platformOrigin}/api/v0/users/get_user_summary  → 充值/赠金钱包 + 累计消费
 *   GET {platformOrigin}/auth-api/v0/users/current      → 账号资料（拿昵称做标题）
 */
import { detectMode } from '../lib/classify.js'
import { fetchJson } from '../lib/http.js'
import { readAccountGrant } from '../lib/keys.js'
import { failResult, okResult, toNumber } from '../lib/result.js'

export const type = 'deepseek-account'

const DEFAULT_ORIGIN = 'https://platform.deepseek.com'

/** 从 summary 里挑一种币种（人民币优先）并汇总钱包。 */
export function summarizeWallets(biz) {
  const normal = Array.isArray(biz?.normal_wallets) ? biz.normal_wallets : []
  const bonus = Array.isArray(biz?.bonus_wallets) ? biz.bonus_wallets : []
  const costs = Array.isArray(biz?.total_costs) ? biz.total_costs : []
  const currencies = [...new Set([...normal, ...bonus, ...costs].map((wallet) => wallet?.currency).filter(Boolean))]
  const currency = currencies.includes('CNY') ? 'CNY' : currencies[0]
  const sum = (wallets, field) =>
    wallets
      .filter((wallet) => wallet?.currency === currency)
      .reduce((total, wallet) => total + (toNumber(wallet[field]) ?? 0), 0)
  const toppedUp = sum(normal, 'balance')
  const granted = sum(bonus, 'balance')
  return {
    currency,
    toppedUp,
    granted,
    total: toppedUp + granted,
    spent: sum(costs, 'amount'),
    hasWallets: normal.length > 0 || bonus.length > 0,
  }
}

export async function query(account, options = {}) {
  const { timeoutMs = 15000, request = fetchJson } = options
  // 显式传 grant: undefined 表示「当作没登录」，测试用；不传才去读凭证库。
  const resolved = 'grant' in options ? options.grant : readAccountGrant()
  if (resolved === undefined) {
    return failResult({
      code: 'not-signed-in',
      message: 'DSH 没有登录 DeepSeek 账号（~/.dsh/.credentials.yaml 里没有 deepseek-account-platform 凭证）',
      meta: { endpoint: DEFAULT_ORIGIN },
    })
  }

  const origin = String(account?.issuer ?? resolved.issuer ?? DEFAULT_ORIGIN).replace(/\/+$/, '')
  const headers = { 'x-dsh-auth-token': resolved.token, accept: 'application/json' }
  const meta = {
    endpoint: origin,
    keyMask: '登录态',
    keySource: 'dsh-login',
    usageUrl: typeof account?.usageUrl === 'string' && account.usageUrl !== ''
      ? account.usageUrl
      : `${origin}/usage`,
  }

  const [summaryOutcome, profileOutcome] = await Promise.allSettled([
    request(`${origin}/api/v0/users/get_user_summary`, { headers, timeoutMs }),
    request(`${origin}/auth-api/v0/users/current`, { headers, timeoutMs }),
  ])

  if (summaryOutcome.status === 'rejected') {
    return failResult({
      code: summaryOutcome.reason?.code ?? 'network-error',
      message: `账号余额接口请求失败：${summaryOutcome.reason?.message ?? String(summaryOutcome.reason)}`,
      meta,
    })
  }

  const response = summaryOutcome.value
  meta.status = response.status
  if (response.status === 401 || response.status === 403) {
    return failResult({
      code: 'auth',
      message: 'DeepSeek 登录态失效，去 设置 → 账号 重新登录后重试',
      meta,
    })
  }
  if (!response.ok) {
    return failResult({
      code: 'http',
      message: `账号接口返回 HTTP ${response.status}：${String(response.text ?? '').slice(0, 160)}`,
      meta,
    })
  }

  const body = response.json ?? {}
  if (typeof body.code === 'number' && body.code !== 0) {
    return failResult({
      code: 'platform',
      message: `平台返回 code=${body.code}：${body.msg || body.biz_msg || '未知错误'}`,
      meta,
    })
  }

  const biz = body?.data?.biz_data ?? body?.biz_data ?? {}
  const wallets = summarizeWallets(biz)
  if (!wallets.hasWallets) {
    return failResult({
      code: 'empty',
      message: '平台没有返回钱包信息（可能账号异常或接口结构变了）',
      meta,
    })
  }

  if (profileOutcome.status === 'fulfilled' && profileOutcome.value?.ok) {
    const profile = profileOutcome.value.json?.data?.biz_data
    if (typeof profile?.id_profile?.name === 'string') meta.owner = profile.id_profile.name
  }

  const detected = detectMode({
    type: 'deepseek-account',
    payload: { balance_infos: [{ currency: wallets.currency, total_balance: wallets.total }] },
    status: response.status,
  })

  const warnings = []
  if (wallets.total <= 0) warnings.push('余额为 0，API 调用会失败')

  return okResult({
    ...detected,
    balance: {
      kind: 'prepaid',
      currency: wallets.currency,
      amount: wallets.total,
      granted: wallets.granted,
      toppedUp: wallets.toppedUp,
      spent: wallets.spent,
      available: wallets.total > 0,
    },
    warnings,
    meta,
  })
}
