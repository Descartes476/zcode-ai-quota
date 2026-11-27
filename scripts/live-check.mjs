/**
 * live-check：用本机真实凭证把所有 provider 查一遍。
 *
 *   node scripts/live-check.mjs             # 全部
 *   node scripts/live-check.mjs 网关 refresh
 *
 * 数据落在 <ZCODE_PLUGIN_DATA>/ai-quota/（可用 ZCODE_PLUGIN_DATA 环境变量改）。
 */
import { createEngine, parseInput } from '../lib/engine.js'

const { terms, refresh } = parseInput(process.argv.slice(2).join(' '))
const engine = createEngine()
const { ok, text } = await engine.report({ terms, refresh })
console.log(text)
process.exit(ok ? 0 : 1)
