/** 文本报告渲染：/quota 的输出就是这里的字符串。 */
import { MODE_LABEL } from './classify.js'

const BAR_WIDTH = 10

const CURRENCY_SYMBOL = { USD: 'US$', CNY: '¥', EUR: '€', JPY: 'JP¥' }

export function money(amount, currency, fixedDigits) {
  if (amount === undefined || amount === null || Number.isNaN(Number(amount))) return '—'
  const symbol = CURRENCY_SYMBOL[currency] ?? (currency === undefined ? '' : `${currency} `)
  const value = Math.abs(Number(amount))
  const digits = Number.isFinite(fixedDigits) ? fixedDigits : value > 0 && value < 0.01 ? 6 : value < 1 ? 4 : 2
  return `${symbol}${Number(amount).toFixed(digits)}`
}

/** 额度窗口里的金额：小额显示成「<¥0.01」，避免一串 0.000067。 */
export function moneyShort(amount, currency) {
  if (amount !== undefined && amount !== null && Number(amount) > 0 && Number(amount) < 0.01) {
    return `<${money(0.01, currency, 2)}`
  }
  return money(amount, currency, 2)
}

export function bar(percent) {
  if (percent === undefined) return '░'.repeat(BAR_WIDTH)
  const filled = Math.min(BAR_WIDTH, Math.max(0, Math.round((percent / 100) * BAR_WIDTH)))
  return '█'.repeat(filled) + '░'.repeat(BAR_WIDTH - filled)
}

export function relativeTime(timestamp, now = Date.now()) {
  if (timestamp === undefined || timestamp === null) return ''
  const delta = Number(timestamp) - now
  if (!Number.isFinite(delta)) return ''
  if (delta <= 0) return '已到重置时间'
  const minutes = Math.floor(delta / 60000)
  if (minutes < 1) return '不足 1 分钟后重置'
  if (minutes < 60) return `${minutes} 分钟后重置`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h${minutes % 60}m 后重置`
  return `${Math.floor(hours / 24)} 天后重置`
}

/** 远端时间：24 小时内用相对时间，超过就给绝对时刻（避免窗口语义误读）。 */
export function resetLabel(timestamp, now = Date.now()) {
  if (timestamp === undefined || timestamp === null) return ''
  const delta = Number(timestamp) - now
  if (!Number.isFinite(delta)) return ''
  if (delta <= 0) return '已到重置时间'
  if (delta > 24 * 3600 * 1000) {
    const date = new Date(Number(timestamp))
    const pad = (n) => String(n).padStart(2, '0')
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())} 重置`
  }
  return relativeTime(timestamp, now)
}

export function clockTime(timestamp) {
  const date = new Date(timestamp)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** 「1,381 / 2,000 学分」 */
function quantity(value) {
  if (value === undefined || value === null || Number.isNaN(Number(value))) return '—'
  return Number(value).toLocaleString('en-US', { maximumFractionDigits: 0 })
}

function renderBalance(balance) {
  if (balance === null || typeof balance !== 'object') return []
  const lines = []
  if (balance.kind === 'prepaid') {
    const parts = []
    if (balance.granted !== undefined) parts.push(`赠金 ${money(balance.granted, balance.currency)}`)
    if (balance.toppedUp !== undefined) parts.push(`充值 ${money(balance.toppedUp, balance.currency)}`)
    const suffix = parts.length > 0 ? `（${parts.join(' / ')}）` : ''
    const state = balance.available === false ? ' · 余额不足' : ' · 可用'
    const spent =
      balance.spent === undefined || balance.spent === 0
        ? ''
        : ` · 累计消费 ${money(balance.spent, balance.currency)}`
    lines.push(`  余额 ${money(balance.amount, balance.currency)}${suffix}${state}${spent}`)
  } else if (balance.kind === 'budget') {
    // 换算过就把原始 USD 值一并写出来，方便和网关自己的 dashboard 对账。
    const native =
      balance.native === undefined
        ? ''
        : `（${money(balance.native.amount, balance.native.currency)} × ${balance.rate}）`
    const used = `${money(balance.amount, balance.currency)}${native}`
    if (balance.unlimited) {
      // 网关用 999999 这类占位表示「不限额」，换算后是个天文数字，别展示。
      lines.push(`  已用 ${used} · 上限≈无上限`)
    } else {
      const limit = balance.limit === undefined ? '未设上限' : money(balance.limit, balance.currency)
      const remaining =
        balance.remaining === undefined ? '' : ` · 剩余 ${money(balance.remaining, balance.currency)}`
      const cycle = balance.budgetDuration === undefined ? '' : ` · 周期 ${balance.budgetDuration}`
      lines.push(`  已用 ${used} / 上限 ${limit}${cycle}${remaining}`)
    }
  } else if (balance.kind === 'credits') {
    lines.push(`  信用额度 ${money(balance.amount, balance.currency)}${balance.remaining === undefined ? '' : ` · 剩余 ${money(balance.remaining, balance.currency)}`}`)
  }
  return lines
}

function renderWindows(windows, now) {
  if (!Array.isArray(windows) || windows.length === 0) return []
  const lines = []
  const width = Math.max(...windows.map((w) => w.label.length))
  for (const window of windows) {
    const percent = window.percent
    const pct = percent === undefined ? '  ?' : `${String(Math.round(percent)).padStart(3)}%`
    // summary 是适配器算好的完整文案（带币种符号），优先用它。
    const counts = typeof window.summary === 'string' && window.summary !== ''
      ? window.summary
      : `${quantity(window.used)} / ${window.limit === undefined ? '—' : quantity(window.limit)} ${window.unitLabel ?? ''}`.trim()
    const reset = resetLabel(window.resetAt, now)
    lines.push(
      `  ${window.label.padEnd(width)}  ${bar(percent)} ${pct}  ${counts}${reset === '' ? '' : `   ${reset}`}`,
    )
  }
  return lines
}

/** `重置卡 2 张 · 到期 11-30 / 12-01` */
export function renderCredits(credits) {
  if (!Array.isArray(credits) || credits.length === 0) return []
  const dates = credits.map((credit) => {
    if (!Number.isFinite(Number(credit?.expiresAt))) return '长期'
    const date = new Date(Number(credit.expiresAt))
    return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  })
  return [`  重置卡 ${credits.length} 张 · 到期 ${dates.join(' / ')}`]
}

function renderPlan(plan) {  if (plan === null || typeof plan !== 'object') return []
  const parts = [plan.name ?? '未知套餐']
  const detail = [plan.tier, plan.cycle, plan.renewAt === undefined ? undefined : `${plan.renewAt} 续订`]
    .filter((item) => typeof item === 'string' && item !== '')
    .join(' · ')
  const status = plan.status !== undefined && plan.status !== 'VALID' ? ` · 状态 ${plan.status}` : ''
  return [`  套餐 ${parts.join('')}${detail === '' ? '' : `（${detail}${status}）`}`]
}

function renderMeta(result) {
  const pieces = [result.type]
  if (result.meta?.endpoint !== undefined) pieces.push(result.meta.endpoint)
  if (result.meta?.owner) pieces.push(result.meta.owner)
  if (result.meta?.keyMask) pieces.push(result.meta.keyMask === '登录态' ? '登录态' : `key ${result.meta.keyMask}`)
  if (result.cached === true) pieces.push('缓存')
  return `  ${pieces.join(' · ')}`
}

export function renderOne(result, now = Date.now()) {
  const marker = result.ok ? '●' : '○'
  const mode = MODE_LABEL[result.mode] ?? result.mode
  const confidence = result.ok ? ` · 置信度 ${Math.round((result.confidence ?? 0) * 100)}%` : ''
  const lines = [`${marker} ${result.label} — ${mode}${confidence}`]
  lines.push(renderMeta(result))

  if (!result.ok) {
    lines.push(`  ✗ ${result.error?.message ?? '查询失败'}`)
  } else {
    lines.push(...renderPlan(result.plan))
    lines.push(...renderBalance(result.balance))
    lines.push(...renderWindows(result.windows, now))
    lines.push(...renderCredits(result.credits))
    if (result.ok && result.reason) lines.push(`  依据 ${result.reason}`)
  }

  for (const warning of result.warnings ?? []) lines.push(`  ⚠ ${warning}`)
  // 文本里也给一条详情地址，方便直接点/复制。
  if (result.ok && result.meta?.usageUrl) lines.push(`  详情 ${result.meta.usageUrl}`)
  return lines.join('\n')
}

export function renderReport(results, { now = Date.now() } = {}) {
  const okCount = results.filter((r) => r.ok).length
  const lines = [`AI 额度 · ${okCount}/${results.length} 个 provider 可用 · ${clockTime(now)}`]
  for (const result of results) {
    lines.push('')
    lines.push(renderOne(result, now))
  }
  if (okCount < results.length) {
    lines.push('', '提示：失败的 provider 多为缺少凭证或 key 权限不足（如网关 /key/info）。')
  }
  return lines.join('\n')
}
