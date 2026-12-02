/**
 * 覆盖项：DSH 老文件（~/.dsh/ai-quota.json）只读作底，本机 overrides.json 才可写。
 *
 * 读单账户 = {...legacy[id], ...zcode[id]}：ZCode 文件里的字段优先；
 * writeOverrides 只写 ZCode 文件（<ZCODE_PLUGIN_DATA>/ai-quota/overrides.json），不碰 DSH。
 *
 * 结构（两边一致）：
 * {
 *   "accounts": {
 *     "公司ai网关": { "currency": "CNY", "rate": 7.2, "carryOver": { "month": "2026-11", "amount": 87.5 } }
 *   }
 * }
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { legacyOverridesPath, migrateFromDsh, overridesPath as zcodeOverridesPath } from './paths.js'

export function overridesPath() {
  const path = zcodeOverridesPath()
  // 覆盖项也迁移：老用户在 DSH 里改过的 currency/rate/limits 不丢。
  migrateFromDsh(path, legacyOverridesPath())
  return path
}

/** DSH 老覆盖项，只读；文件缺失/坏 JSON 都给空对象。 */
export function readLegacyOverrides({ path = legacyOverridesPath() } = {}) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    const accounts = parsed?.accounts
    return accounts !== null && typeof accounts === 'object' ? accounts : {}
  } catch {
    return {}
  }
}

/** 本机覆盖项（可写层）。 */
export function readLocalOverrides({ path = overridesPath() } = {}) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    const accounts = parsed?.accounts
    return accounts !== null && typeof accounts === 'object' ? accounts : {}
  } catch {
    return {}
  }
}

/**
 * 合并视角：legacy 作底、本机按账户覆盖（zcode 优先）。
 * deps.path 指定本机 overrides 文件路径（引擎的 overridesPath 配置 / 测试注入走它）。
 */
export function readOverrides(deps = {}) {
  const legacy = deps.legacy ?? readLegacyOverrides()
  const local = deps.local ?? readLocalOverrides(deps.path === undefined ? {} : { path: deps.path })
  const merged = { ...legacy }
  for (const [id, patch] of Object.entries(local)) {
    merged[id] =
      patch === null || typeof patch !== 'object'
        ? patch
        : { ...(merged[id] !== null && typeof merged[id] === 'object' ? merged[id] : {}), ...patch }
  }
  return merged
}

/** 覆盖项按 account id 合并；id 本身不允许被覆盖，否则缓存和过滤会错位。 */
export function applyOverrides(accounts, overrides = {}) {
  return accounts.map((account) => {
    const patch = overrides[account.id]
    if (patch === null || typeof patch !== 'object') return account
    return { ...account, ...patch, id: account.id }
  })
}

/**
 * 把一批改动合并进本机 overrides.json 并原子写回（tmp + rename）。
 * 只动 patch 里出现的账户与字段；patch 值为 null 表示删掉该账户的本机覆盖项
 * （legacy 那层不受影响，下次读取会重新露出底下的值）。
 *
 * @param {Record<string, object|null>} patch 按 account id 的增量
 * @returns {object} 写回后的本机覆盖项
 */
export function writeOverrides(patch, { path = overridesPath() } = {}) {
  const accounts = { ...readLocalOverrides({ path }) }
  for (const [id, value] of Object.entries(patch ?? {})) {
    if (value === null) {
      delete accounts[id]
      continue
    }
    if (value === null || typeof value !== 'object') continue
    accounts[id] = { ...(accounts[id] ?? {}), ...value }
  }
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify({ accounts }, null, 2)}\n`, 'utf8')
  renameSync(tmp, path)
  return accounts
}
