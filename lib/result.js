/** 统一结果结构：所有适配器都返回这一套字段，渲染层只认它。 */

export function toNumber(value) {
  if (value === null || value === undefined || value === '') return undefined
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

export function okResult({
  mode,
  confidence,
  reason,
  balance = null,
  windows = [],
  plan = null,
  credits = [],
  meta = {},
  warnings = [],
}) {
  return {
    ok: true,
    mode,
    confidence,
    reason,
    balance,
    windows,
    plan,
    credits,
    meta,
    warnings,
    error: null,
    fetchedAt: Date.now(),
  }
}

export function failResult({ code, message, meta = {}, warnings = [] }) {
  return {
    ok: false,
    mode: 'unknown',
    confidence: 0,
    reason: '查询失败',
    balance: null,
    windows: [],
    plan: null,
    credits: [],
    meta,
    warnings,
    error: { code, message },
    fetchedAt: Date.now(),
  }
}

export function missingKeyResult(account, meta = {}) {
  const envName = account?.apiKeyEnv ?? '（未配置 apiKeyEnv）'
  return failResult({
    code: 'missing-key',
    message: `缺少凭证：${envName} 未在环境变量或 ~/.dsh/.credentials.yaml 的 refs 中找到`,
    meta,
  })
}

/** 把百分比压回 0-100，非数字返回 undefined。 */
export function clampPercent(value) {
  const number = toNumber(value)
  if (number === undefined) return undefined
  return Math.min(100, Math.max(0, number))
}
