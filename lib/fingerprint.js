/**
 * 账户配置指纹：把「影响额度窗口计算与展示」的字段（含凭证）哈希成一个短指纹，
 * 随每次查询结果写进快照。面板/快照读取时与当前配置比对——不一致说明快照是
 * 旧口径时代的数据（如改了 rate/spendScope/carryOver/换 key），宁可直接标记
 * 「需要刷新」也不能拿旧窗口冒充当前额度。
 */
import { createHash } from 'node:crypto'

const RELEVANT_KEYS = [
  // 凭证：换 key 后旧结果（尤其错误信息「令牌已过期」）不应继续展示。
  'apiKey',
  'apiKeyEnv',
  'issuer',
  // 窗口计算口径。
  'baseURL',
  'limits',
  'spendScope',
  'dayStartHour',
  'carryOver',
  'currency',
  'rate',
  'probeModel',
  'probe',
  'manualOnly',
  // 展示相关。
  'label',
  'usageUrl',
]

/** @returns {string} 16 位短指纹（sha256 截断，碰撞概率可忽略） */
export function accountFingerprint(account) {
  const picked = {}
  for (const key of RELEVANT_KEYS) picked[key] = account?.[key] ?? null
  return createHash('sha256').update(JSON.stringify(picked)).digest('hex').slice(0, 16)
}

/**
 * 快照里的账户是否与当前配置一致。
 * 旧版本快照没有 configHash 字段 → 视为过期（升级后强制刷新一次，淘汰旧口径窗口）。
 */
export function isSnapshotFresh(savedAccount, currentAccount) {
  return (
    savedAccount !== null &&
    typeof savedAccount === 'object' &&
    typeof savedAccount.configHash === 'string' &&
    savedAccount.configHash !== '' &&
    savedAccount.configHash === accountFingerprint(currentAccount)
  )
}
