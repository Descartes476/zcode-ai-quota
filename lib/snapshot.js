/**
 * 上次查询结果落盘：<ZCODE_PLUGIN_DATA>/ai-quota/last.json。
 * 打开面板时直接读它，不触发任何外部请求。
 * 只有用户点「全部查询」或单卡刷新时才会真的去查 provider。
 * 首次读取若本地没有而 DSH 老插件有（~/.dsh/ai-quota-last.json）→ 复制迁移。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { dshSnapshotPath, migrateFromDsh, snapshotPath as zcodeSnapshotPath } from './paths.js'

export function snapshotPath() {
  // 每次读取顺手做一次「本地缺失 → DSH 迁移」，幂等且开销可忽略。
  const path = zcodeSnapshotPath()
  migrateFromDsh(path, dshSnapshotPath())
  return path
}

export function readSnapshot({ path = snapshotPath() } = {}) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.accounts)) return undefined
    return parsed
  } catch {
    return undefined
  }
}

export function writeSnapshot(payload, { path = snapshotPath() } = {}) {
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(payload, null, 2), 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * 单卡刷新后把这一条并回上次的快照；快照还不存在时以这条结果新建。
 * （修复：全新数据目录下 refresh_one 之前静默不落盘，面板永远读不到单卡结果。）
 */
export function mergeSnapshotAccount(account, { path = snapshotPath(), now = Date.now() } = {}) {
  const saved = readSnapshot({ path })
  if (saved === undefined) {
    const created = {
      ok: account.ok === true,
      generatedAt: now,
      okCount: account.ok === true ? 1 : 0,
      accounts: [account],
    }
    writeSnapshot(created, { path })
    return created
  }
  const accounts = saved.accounts.map((item) => (item.id === account.id ? account : item))
  const next = {
    ...saved,
    generatedAt: now,
    okCount: accounts.filter((item) => item.ok).length,
    accounts,
  }
  writeSnapshot(next, { path })
  return next
}
