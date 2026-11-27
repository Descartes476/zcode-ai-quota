/**
 * 凭证解析：config.apiKey → 环境变量 → DSH 凭证库（~/.dsh/.credentials.yaml 的 refs 段）。
 *
 * 为什么读 .credentials.yaml：DSH 的 provider 用 `apiKeyEnv` 声明密钥名，密钥本身存在
 * 凭证库里、运行时才注入。插件独立进程里拿不到那次注入，所以直接按同名 ref 取。
 * 只读、只用于请求头，任何输出都不带明文。
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function credentialsPath() {
  return join(homedir(), '.dsh', '.credentials.yaml')
}

/**
 * 解析 refs 段：`refs:` 之后、缩进的行形如 `  NAME: value`。
 * 值按行内首个冒号 + 空白切分，避免 key 里的 `:`（base64 尾部）被误切。
 */
export function parseCredentialRefs(text) {
  const refs = {}
  if (typeof text !== 'string' || text === '') return refs
  const lines = text.split(/\r?\n/)
  let inRefs = false
  for (const line of lines) {
    if (/^refs:\s*$/.test(line)) {
      inRefs = true
      continue
    }
    if (inRefs && /^\S/.test(line)) break
    if (!inRefs) continue
    const match = /^\s+([A-Za-z0-9_][\w.-]*):\s*(.+?)\s*$/.exec(line)
    if (match) refs[match[1]] = match[2]
  }
  return refs
}

let cachedRefs

export function readCredentialRefs({ reload = false } = {}) {
  if (!reload && cachedRefs !== undefined) return cachedRefs
  try {
    cachedRefs = parseCredentialRefs(readFileSync(credentialsPath(), 'utf8'))
  } catch {
    cachedRefs = {}
  }
  return cachedRefs
}

/**
 * DSH 登录态凭证（records 段），目前用到的是 DeepSeek 账号：
 *   deepseek-account-platform/default:
 *     kind: grant
 *     payload: { token, issuer }
 * 这类凭证不是「给第三方用的 API key」，而是 DSH 自己登录后的会话凭据。
 */
export function parseCredentialGrants(text) {
  const grants = {}
  if (typeof text !== 'string' || text === '') return grants
  let inRecords = false
  let currentKey = null
  let inPayload = false
  for (const line of text.split(/\r?\n/)) {
    if (/^records:\s*$/.test(line)) {
      inRecords = true
      continue
    }
    if (inRecords && /^\S/.test(line)) break
    if (!inRecords) continue
    const keyMatch = /^ {2}([A-Za-z0-9_][\w.\/-]*):\s*$/.exec(line)
    if (keyMatch !== null) {
      currentKey = keyMatch[1]
      inPayload = false
      continue
    }
    if (currentKey !== null && /^\s+payload:\s*$/.test(line)) {
      inPayload = true
      continue
    }
    if (inPayload && currentKey !== null) {
      const field = /^\s+(token|issuer):\s*(.+?)\s*$/.exec(line)
      if (field !== null) {
        grants[currentKey] ??= {}
        grants[currentKey][field[1]] = field[2]
      }
    }
  }
  return grants
}

let cachedGrants

export function readCredentialGrants({ reload = false } = {}) {
  if (!reload && cachedGrants !== undefined) return cachedGrants
  try {
    cachedGrants = parseCredentialGrants(readFileSync(credentialsPath(), 'utf8'))
  } catch {
    cachedGrants = {}
  }
  return cachedGrants
}

/** DeepSeek 账号登录态的凭据键（DSH 自己的常量）。 */
export const DEEPSEEK_ACCOUNT_GRANT = 'deepseek-account-platform/default'

export function readAccountGrant({ grants = readCredentialGrants() } = {}) {
  const grant = grants[DEEPSEEK_ACCOUNT_GRANT]
  if (grant === undefined || typeof grant.token !== 'string' || grant.token === '') return undefined
  return { token: grant.token, issuer: typeof grant.issuer === 'string' ? grant.issuer : undefined }
}

/**
 * @returns {{key: string|undefined, source: 'config'|'env'|'credentials'|'none', envName?: string}}
 */
export function resolveApiKey(account, { refs = readCredentialRefs() } = {}) {
  if (typeof account?.apiKey === 'string' && account.apiKey !== '') {
    return { key: account.apiKey, source: 'config' }
  }
  const envName = account?.apiKeyEnv
  if (typeof envName !== 'string' || envName === '') return { key: undefined, source: 'none' }
  const fromEnv = process.env[envName]
  if (typeof fromEnv === 'string' && fromEnv !== '') return { key: fromEnv, source: 'env', envName }
  const fromStore = refs[envName]
  if (typeof fromStore === 'string' && fromStore !== '') {
    return { key: fromStore, source: 'credentials', envName }
  }
  return { key: undefined, source: 'none', envName }
}

/** 只暴露尾部 4 位，用于报告里区分「哪个 key」。 */
export function maskKey(key) {
  if (typeof key !== 'string' || key === '') return ''
  if (key.length <= 8) return '***'
  return `${key.slice(0, 3)}…${key.slice(-4)}`
}
