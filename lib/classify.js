/**
 * 额度语义识别：从「一次探测的响应」推断这是订阅制 coding plan 还是计量计费。
 *
 * 设计原则：
 * - 证据优先，类型先验只用来加权，不用来硬编码结论；
 * - 证据不足时返回 unknown + 低置信度，绝不猜——猜错会让用户误判剩余额度；
 * - 每条结论都带 reason，方便用户/日志复核。
 */

/**
 * 窗口单位（Z.ai 未公开文档，按真实账号校准）：
 *   3 = 小时（`3/5` → 5 小时会话窗口，2000 学分）
 *   6 = 周  （`6/1` → 周额度 10000 学分；nextResetTime 是下一个周的刷新点，不是次日）
 *   5 = 月（搜索次数一类，按自然月重置）
 * 注意 `number` 只是该单位下的份数，不代表「多少天」。
 */
export const UNIT_LABEL = { 3: '小时', 4: '周', 5: '月', 6: '周' }

/** `3/5` → 「5 小时窗口」；`6/1` → 「周窗口」。 */
export function windowLabel(unit, count) {
  if (unit === 3) return `${count} 小时窗口`
  if (unit === 6 || unit === 4) return count === 1 ? '周窗口' : `${count} 周窗口`
  if (unit === 5) return count === 1 ? '月窗口' : `${count} 月窗口`
  return '额度窗口'
}

export const MODE_LABEL = {
  'coding-plan': '订阅制 coding plan',
  metered: '计量',
  unknown: '未识别',
}

function decision(mode, confidence, reason) {
  return { mode, confidence: Math.min(1, Math.max(0, confidence)), reason }
}

/** 兼容 `{data:{limits}}`、`{limits}` 与数组三种返回形态。 */
export function extractLimits(payload) {
  if (payload === null || typeof payload !== 'object') return []
  const candidates = [payload.limits, payload.data?.limits, payload.data?.data?.limits]
  for (const value of candidates) {
    if (Array.isArray(value)) return value.filter((item) => item !== null && typeof item === 'object')
  }
  return []
}

/** 带滚动窗口的配额项：有单位/数量，或有重置时间。 */
function isWindowLimit(limit) {
  if (Number.isFinite(Number(limit.unit)) && Number.isFinite(Number(limit.number))) return true
  return Number.isFinite(Number(limit.nextResetTime))
}

/** 从 headers 里安全取数字（值可能是 string / number / undefined）。 */
function headerNumber(headers, name) {
  const raw = headers?.[name]
  if (raw === undefined || raw === null || raw === '') return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}

/**
 * @param {object} evidence
 * @param {string} [evidence.type]      provider 类型（先验）
 * @param {any}    [evidence.payload]   解析后的响应体
 * @param {object} [evidence.headers]   响应头（小写键）
 * @param {number} [evidence.status]    HTTP 状态码
 * @param {object} [evidence.error]     { code, message }
 * @returns {{mode: string, confidence: number, reason: string}}
 */
export function detectMode(evidence = {}) {
  const { type, payload, headers, status, error } = evidence
  const body = payload !== null && typeof payload === 'object' ? payload : {}
  const isPlanType = type === 'zai-coding'

  // 1. 滚动窗口配额 —— 订阅制套餐最硬的特征（5h 会话 / 日 / 周窗口 + 重置时间）。
  const limits = extractLimits(body)
  if (limits.length > 0 && limits.some(isWindowLimit)) {
    return decision(
      'coding-plan',
      isPlanType ? 0.98 : 0.9,
      '响应包含按窗口重置的配额（unit/number + nextResetTime），这是订阅制套餐的计费形态',
    )
  }

  // 2. 预付余额 —— 充值型计量。
  if (Array.isArray(body.balance_infos) || body.total_balance !== undefined) {
    return decision(
      'metered',
      type === 'deepseek' ? 0.98 : 0.95,
      '响应包含预付余额字段（balance_infos / total_balance）',
    )
  }

  // 3. LiteLLM 网关：chat 响应头会回传 key 级花费与预算。
  if (headerNumber(headers, 'x-litellm-key-spend') !== undefined) {
    return decision('metered', 0.92, '网关在响应头回传 x-litellm-key-spend，属于按量计费 + 预算封顶')
  }

  // 4. 预算上限字段。
  const budget = body.max_budget ?? body.info?.max_budget
  if (budget !== undefined) {
    return decision('metered', 0.9, '响应包含预算上限（max_budget），属于计量 + 预算封顶')
  }

  // 5. 信用额度（OpenRouter 一类）。
  if (body.total_credits !== undefined || body.limit_remaining !== undefined) {
    return decision('metered', 0.85, '响应包含信用额度字段（total_credits / limit_remaining）')
  }

  // 6. 错误签名。
  if (status === 402 || error?.code === 'insufficient_quota') {
    return decision('metered', 0.6, '返回 402 / insufficient_quota，说明存在预付额度池')
  }
  if (status === 429) {
    return decision('unknown', 0.3, '只有 429 限流，无法区分余额型还是套餐型')
  }

  return decision('unknown', 0.2, '响应中没有可识别的额度字段')
}
