/**
 * 自动发现：把用户已经在用的 provider 找出来，零配置就能查。
 *
 * 两个来源：
 * 1. 已知环境变量 / DSH 凭证库 refs 里的标准名字（DEEPSEEK_API_KEY 等）；
 * 2. DSH profile 的 cordis.patch.yml 里 llm-pi-ai 的 providers 段——那里写死了
 *    apiKeyEnv / baseURL / models，正是插件最该复用的配置。
 *
 * 解析是行式的、只认少量键：YAML 全量解析要引依赖，为一个 patch 文件不值。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { readAccountGrant } from './keys.js'
import { readCodexAuth } from '../adapters/chatgpt.js'

const OFFICIAL_HOSTS = [
  { pattern: /^(?:www\.)?api\.deepseek\.com$/i, type: 'deepseek', label: 'DeepSeek 官方' },
  { pattern: /^(?:www\.)?open\.bigmodel\.cn$/i, type: 'zai-coding', label: 'GLM Coding' },
  { pattern: /^(?:www\.)?api\.z\.ai$/i, type: 'zai-coding', label: 'GLM Coding' },
]

/** 名字 → provider。只收「有公开额度接口」的，避免发现一堆查不了的类型。 */
export const KNOWN_ENV_PROVIDERS = [
  { id: 'deepseek', env: 'DEEPSEEK_API_KEY', type: 'deepseek', label: 'DeepSeek 官方', baseURL: 'https://api.deepseek.com' },
  { id: 'glm-coding-cn', env: 'ZAI_CODING_CN_API_KEY', type: 'zai-coding', label: 'GLM Coding（国内）', baseURL: 'https://open.bigmodel.cn' },
  { id: 'glm-coding', env: 'GLM_API_KEY', type: 'zai-coding', label: 'GLM Coding', baseURL: 'https://open.bigmodel.cn' },
  { id: 'glm-coding-global', env: 'ZAI_API_KEY', type: 'zai-coding', label: 'GLM Coding（国际）', baseURL: 'https://api.z.ai' },
  { id: 'openai', env: 'OPENAI_ADMIN_KEY', type: 'openai', label: 'OpenAI', baseURL: 'https://api.openai.com' },
]

function hostOf(baseURL) {
  try {
    return new URL(baseURL).hostname
  } catch {
    return undefined
  }
}

function classifyBaseURL(baseURL) {
  const host = hostOf(baseURL)
  if (host === undefined) return undefined
  const official = OFFICIAL_HOSTS.find((entry) => entry.pattern.test(host))
  if (official !== undefined) return { type: official.type, label: official.label }
  return { type: 'litellm', label: host }
}

/** 保留中日韩字符：provider id 要能在 `/quota 网关` 这种中文过滤下命中。 */
function slug(text, fallback = 'provider') {
  const value = String(text ?? '')
    .replace(/[^\p{L}\p{N}_.-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
  return value === '' ? fallback : value
}

/**
 * 解析 `providers:` 段，返回 [{ id, apiKeyEnv, baseURL, api, displayName, models }]。
 * 只认白名单键；models 只取 `- id:` 行，用来给网关探测挑一个可用的模型。
 */
export function parseProviders(text) {
  if (typeof text !== 'string' || text === '') return []
  const lines = text.split(/\r?\n/)
  const providers = []
  const KEYS = new Set(['apiKeyEnv', 'baseURL', 'api', 'displayName', 'name'])

  for (let index = 0; index < lines.length; index += 1) {
    if (!/^\s*providers:\s*$/.test(lines[index])) continue
    const providersIndent = (lines[index].match(/^\s*/) ?? [''])[0].length
    let current = null
    for (index += 1; index < lines.length; index += 1) {
      const line = lines[index]
      if (line.trim() === '' || /^\s*#/.test(line)) continue
      const indent = (line.match(/^\s*/) ?? [''])[0].length
      if (indent <= providersIndent) {
        index -= 1
        break
      }
      const providerMatch = /^\s{2,}([A-Za-z0-9_.@-]+):\s*$/.exec(line)
      if (providerMatch !== null && indent === providersIndent + 2) {
        current = { id: providerMatch[1], models: [] }
        providers.push(current)
        continue
      }
      if (current === null) continue
      const modelMatch = /^\s*-\s*id:\s*(.+?)\s*$/.exec(line)
      if (modelMatch !== null) {
        current.models.push(modelMatch[1].replace(/^["']|["']$/g, ''))
        continue
      }
      const keyMatch = /^\s+([A-Za-z][A-Za-z0-9_]*):\s*(.+?)\s*$/.exec(line)
      if (keyMatch !== null && KEYS.has(keyMatch[1])) {
        current[keyMatch[1]] = keyMatch[2].replace(/^["']|["']$/g, '')
      }
    }
  }
  return providers.filter((entry) => typeof entry.apiKeyEnv === 'string' && entry.apiKeyEnv !== '')
}

export function profilesDir() {
  return join(homedir(), '.dsh', 'profiles')
}

/** 扫描所有 profile 的 cordis.patch.yml。 */
export function readProfileProviders({ dir = profilesDir() } = {}) {
  let names
  try {
    names = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const found = []
  for (const entry of names) {
    if (!entry.isDirectory()) continue
    const file = join(dir, entry.name, 'cordis.patch.yml')
    try {
      found.push(...parseProviders(readFileSync(file, 'utf8')))
    } catch {
      /* 没有该文件就跳过 */
    }
  }
  return found
}

/**
 * @param {{config?: any[], refs?: Record<string,string>, env?: Record<string,string|undefined>,
 *          providers?: any[], grant?: {token: string, issuer?: string}}} input
 * @returns {Array} 可直接喂给 queryAll 的 accounts
 */
export function discoverAccounts({
  config = [],
  refs = {},
  env = process.env,
  providers,
  grant = readAccountGrant(),
  codexAuth = readCodexAuth(),
} = {}) {
  const declared = new Set(config.map((account) => account.apiKeyEnv).filter(Boolean))
  const accounts = []
  const seen = new Set()

  const push = (account) => {
    const signature = `${account.type}|${account.baseURL}|${account.apiKeyEnv}`
    if (seen.has(signature)) return
    seen.add(signature)
    accounts.push(account)
  }

  // 0. DSH 已登录的 DeepSeek 账号：不需要任何 API key，直接读登录态凭证。
  // 传 grant: null 表示「假装没登录」，测试里用得上。
  const accountGrant = grant === null ? undefined : grant
  if (accountGrant !== undefined && !declared.has('DEEPSEEK_ACCOUNT_GRANT')) {
    push({
      id: 'deepseek-account',
      type: 'deepseek-account',
      label: 'DeepSeek 账号',
      issuer: accountGrant.issuer,
    })
  }

  // 0.5 Codex 登录的 ChatGPT 订阅（Plus/Pro）：同样不需要 API key。
  // 传 codexAuth: null 表示「假装没登录」。
  const codex = codexAuth === null ? undefined : codexAuth
  if (codex !== undefined && !declared.has('CHATGPT_CODEX_AUTH')) {
    push({ id: 'chatgpt', type: 'chatgpt', label: 'ChatGPT（Codex）' })
  }

  // 1. 已知标准名：只要环境变量或凭证库里存在就纳入
  for (const known of KNOWN_ENV_PROVIDERS) {
    if (declared.has(known.env)) continue
    // 已经有登录态账号时，同一个平台账户的 API key 余额是同一笔钱，别重复展示。
    if (accountGrant !== undefined && known.type === 'deepseek') continue
    const present = typeof env[known.env] === 'string' || typeof refs[known.env] === 'string'
    if (!present) continue
    push({
      id: known.id,
      type: known.type,
      label: known.label,
      baseURL: known.baseURL,
      apiKeyEnv: known.env,
    })
  }

  // 2. profile 里 llm-pi-ai 的 providers（公司网关就藏在这里）
  for (const provider of providers ?? readProfileProviders()) {
    if (declared.has(provider.apiKeyEnv)) continue
    // 没有凭证就没必要发现：查出来也只会是一行「缺少凭证」的噪音。
    const hasSecret =
      typeof env[provider.apiKeyEnv] === 'string' || typeof refs[provider.apiKeyEnv] === 'string'
    if (!hasSecret) continue
    const base = provider.baseURL
    if (typeof base !== 'string' || base === '') continue
    const kind = classifyBaseURL(base)
    if (kind === undefined) continue
    push({
      id: slug(provider.displayName ?? provider.id ?? kind.label, slug(provider.id ?? kind.label)),
      type: kind.type,
      label: provider.displayName ?? provider.id ?? kind.label,
      baseURL: base.replace(/\/+$/, ''),
      apiKeyEnv: provider.apiKeyEnv,
      models: provider.models,
    })
  }

  return accounts
}
