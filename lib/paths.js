/**
 * 数据根：ZCODE_PLUGIN_DATA（默认 ~/.zcode/plugin-data）下的 ai-quota/。
 *
 *   state.json      本地用量台账（每次查询的 (时间, 花费) 采样）
 *   last.json       上次查询快照（打开面板只读它，不触发外部请求）
 *   overrides.json  本机覆盖项（面板「修正」写的就是它）
 *   config.json     显式账户清单（可选；自动发现已覆盖大多数场景）
 *
 * 首次读取时若本地没有而 DSH 老插件有（~/.dsh/ai-quota-state.json / ai-quota-last.json），
 * 整文件复制迁移过来，不动 DSH 原件。
 */
import { existsSync } from 'node:fs'
import { copyFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** <ZCODE_PLUGIN_DATA>/ai-quota（ZCODE_PLUGIN_DATA 默认 ~/.zcode/plugin-data）。 */
export function dataDir(env = process.env) {
  const root = typeof env.ZCODE_PLUGIN_DATA === 'string' && env.ZCODE_PLUGIN_DATA.trim() !== ''
    ? env.ZCODE_PLUGIN_DATA
    : join(homedir(), '.zcode', 'plugin-data')
  return join(root, 'ai-quota')
}

export function statePath(env = process.env) {
  return join(dataDir(env), 'state.json')
}

export function snapshotPath(env = process.env) {
  return join(dataDir(env), 'last.json')
}

export function overridesPath(env = process.env) {
  return join(dataDir(env), 'overrides.json')
}

export function configPath(env = process.env) {
  return join(dataDir(env), 'config.json')
}

function dshHome(env = process.env) {
  return typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== '' ? env.DSH_HOME : join(homedir(), '.dsh')
}

export function dshStatePath(env = process.env) {
  return join(dshHome(env), 'ai-quota-state.json')
}

export function dshSnapshotPath(env = process.env) {
  return join(dshHome(env), 'ai-quota-last.json')
}

/** DSH 老插件的覆盖项：只读作底，本机 overrides.json 才可写。 */
export function legacyOverridesPath(env = process.env) {
  return join(dshHome(env), 'ai-quota.json')
}

/**
 * 一次性迁移：本地没有 target 而 DSH 有 source → 复制过来。
 * @returns {boolean} 是否发生了复制
 */
export function migrateFromDsh(target, source) {
  if (existsSync(target) || !existsSync(source)) return false
  try {
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(source, target)
    return true
  } catch {
    return false
  }
}
