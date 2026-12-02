#!/usr/bin/env node
/**
 * zcode-ai-quota — MCP stdio server（零依赖，手写 JSON-RPC）。
 *
 * 帧格式：一行一个 JSON-RPC 消息。initialize 回显客户端 protocolVersion；
 * 通知不回包；解析失败 -32700；未知方法 -32601。
 *
 * 5 个工具（全部带 _meta.ui：模型调用时侧栏面板自动打开，surface: "quota"）：
 *   quota_report         文本报告（/quota 的等价物；terms 过滤、refresh 绕过缓存）
 *   quota_snapshot       读上次快照 + known 账户清单（不发外部请求）
 *   quota_refresh_one    单卡刷新并回快照
 *   quota_refresh_all    全部重查并覆盖快照
 *   quota_correct_monthly 月额度纠正（carryOver 写回本机覆盖项）
 *
 * 数据落在 <ZCODE_PLUGIN_DATA>/ai-quota/；首次读取自动从 DSH 老数据迁移。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createEngine, readConfigFile } from '../lib/engine.js'

export const SERVER_NAME = 'zcode-ai-quota'
export const SERVER_VERSION = '0.1.0'
export const PANEL_URI = 'ui://zcode-ai-quota/panel.html'
export const PANEL_MIME = 'text/html;profile=mcp-app'

const here = dirname(fileURLToPath(import.meta.url))
const PANEL_FILE = join(here, '..', 'ui', 'panel.html')

function readPanelHtml() {
  return readFileSync(PANEL_FILE, 'utf8')
}

function schema(properties, required, description) {
  return { type: 'object', ...(description === undefined ? {} : { description }), properties, ...(required === undefined || required.length === 0 ? {} : { required }) }
}

const str = (description) => ({ type: 'string', description })
const strArray = (description) => ({ type: 'array', items: { type: 'string' }, description })

function toolText(text, structure) {
  return {
    content: [{ type: 'text', text }],
    ...(structure === undefined ? {} : { structuredContent: structure }),
  }
}

function errorText(message) {
  return { isError: true, content: [{ type: 'text', text: `✗ ${message}` }] }
}

/** 组装 5 个工具的定义。 */
export function buildTools() {
  const ui = { resourceUri: PANEL_URI, surface: 'quota', visibility: ['model', 'app'] }
  return [
    {
      name: 'quota_report',
      description: '查询所有 AI provider 的额度与用量，输出文本报告（模式识别：订阅制 coding plan / 计量）。用户问「我的额度」「还剩多少」时用它。',
      inputSchema: schema({
        terms: strArray('provider 关键字过滤，如 ["网关"]'),
        refresh: { type: 'boolean', description: '绕过缓存强制重查（默认 false，5 分钟内的结果走缓存）' },
      }),
      _meta: { ui },
    },
    {
      name: 'quota_snapshot',
      description: '读取上次查询的快照 JSON + 账户清单（known，含 manualOnly 标记）。不发任何外部请求，毫秒级返回；面板的数据源。',
      inputSchema: schema({}),
      _meta: { ui },
    },
    {
      name: 'quota_refresh_one',
      description: '只重查一个 provider，并把结果并回上次快照。',
      inputSchema: schema({ id: str('账户 id（quota_snapshot 的 known 列表里）') }, ['id']),
      _meta: { ui },
    },
    {
      name: 'quota_refresh_all',
      description: '重查所有 provider（含 manualOnly 的网关），覆盖上次快照。',
      inputSchema: schema({}),
      _meta: { ui },
    },
    {
      name: 'quota_correct_monthly',
      description: '月额度手动修正：对着网关后台把「本月已用」改成实际值。自动算 carryOver（目标值 − 台账实测）写进本机覆盖项，快照立即生效，跨月自动失效。',
      inputSchema: schema({
        id: str('账户 id'),
        monthly: { type: 'number', description: '本月实际已用金额（正数，单位与账户展示币种一致）' },
      }, ['id', 'monthly']),
      _meta: { ui },
    },
  ]
}

async function runTool(engine, name, args) {
  switch (name) {
    case 'quota_report': {
      const terms = Array.isArray(args?.terms) ? args.terms.map(String) : typeof args?.terms === 'string' ? [args.terms] : []
      const { ok, text } = await engine.report({ terms, refresh: args?.refresh === true })
      return toolText(text)
    }
    case 'quota_snapshot': {
      const data = engine.snapshot()
      const manual = data.known.filter((account) => account.manualOnly).map((account) => account.id)
      return toolText(
        `上次查询${data.generatedAt === null || data.generatedAt === undefined ? '还没有记录' : `：${data.okCount}/${data.accounts.length} 个 provider 可用`}；共 ${data.known.length} 个账户${manual.length > 0 ? `（手动查询：${manual.join('、')}）` : ''}。完整 JSON 见 structuredContent。`,
        data,
      )
    }
    case 'quota_refresh_one': {
      const account = await engine.refreshOne(String(args?.id ?? ''))
      return toolText(
        `已重查「${account.label}」：${account.ok ? '成功' : `失败（${account.error?.message ?? '未知原因'}）`}。`,
        account,
      )
    }
    case 'quota_refresh_all': {
      const payload = await engine.refreshAll()
      return toolText(
        `全部重查完成：${payload.okCount}/${payload.accounts.length} 个 provider 可用。`,
        payload,
      )
    }
    case 'quota_correct_monthly': {
      const id = String(args?.id ?? '')
      const monthly = Number(args?.monthly)
      const result = await engine.correct(id, monthly)
      return toolText(
        result.account !== null
          ? `已把「${id}」的月额度改成 ${monthly}（carryOver ${result.carryOver}，仅 ${result.month} 生效），面板立即生效。`
          : `修正已保存（carryOver ${result.carryOver}）；该账户还没有查询快照，下次查询生效。`,
        result,
      )
    }
    default:
      return errorText(`未知工具：${name}`)
  }
}

/**
 * 方法处理器（导出给测试与 panel-host）：(method, params) → result。
 */
export function createMethodHandler(deps = {}) {
  const config = deps.config ?? readConfigFile()
  // deps.request：注入自定义请求函数（测试防联网），透传给引擎 → 适配器。
  const engine =
    deps.engine ??
    createEngine(deps.engineConfig ?? config, deps.request === undefined ? {} : { request: deps.request })
  if (deps.startCaptures !== false && engine.startCaptures !== undefined && deps.noCaptures !== true) {
    engine.startCaptures()
  }
  const panelHtml = deps.panelHtml ?? readPanelHtml()
  const tools = deps.tools ?? buildTools()
  const resources = deps.resources ?? [
    { uri: PANEL_URI, name: 'AI 额度', description: 'zcode-ai-quota 侧栏面板（MCP App）', mimeType: PANEL_MIME },
  ]

  return async function handleMethod(method, params) {
    switch (method) {
      case 'initialize': {
        const requested = typeof params?.protocolVersion === 'string' && params.protocolVersion !== ''
          ? params.protocolVersion
          : '2025-06-18'
        return {
          protocolVersion: requested,
          capabilities: { tools: { listChanged: false }, resources: { subscribe: false } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: 'zcode-ai-quota：查各 AI provider 的额度。quota_report 给文本报告；quota_snapshot 是面板数据源；quota_correct_monthly 修正月额度。',
        }
      }
      case 'ping':
        return {}
      case 'tools/list':
        return { tools }
      case 'tools/call': {
        const name = String(params?.name ?? '')
        if (!tools.some((tool) => tool.name === name)) {
          const error = new Error(`未知工具：${name || '(空)'}`)
          error.code = -32602
          throw error
        }
        try {
          return await runTool(engine, name, params?.arguments ?? {})
        } catch (error) {
          return errorText(error?.message ?? String(error))
        }
      }
      case 'resources/list':
        return { resources }
      case 'resources/read': {
        const uri = String(params?.uri ?? '')
        if (uri !== PANEL_URI) {
          const error = new Error(`未知资源：${uri || '(空)'}`)
          error.code = -32602
          throw error
        }
        return { contents: [{ uri: PANEL_URI, mimeType: PANEL_MIME, text: panelHtml }] }
      }
      default: {
        const error = new Error(`未知方法：${method ?? '(空)'}`)
        error.code = -32601
        throw error
      }
    }
  }
}

/**
 * stdio 主循环：一行一个 JSON-RPC。通知（无 id）不回包；坏行回 -32700（id null）。
 */
export function createRpcTransport(handleMethod, { input = process.stdin, output = process.stdout } = {}) {
  let buffer = ''
  input.setEncoding('utf8')
  input.on('data', (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line === '') continue
      dispatch(line)
    }
  })

  function send(message) {
    output.write(`${JSON.stringify(message)}\n`)
  }

  function dispatch(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: '请求不是合法 JSON' } })
      return
    }
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: '请求必须是单个 JSON-RPC 对象' } })
      return
    }
    const { id, method, params } = message
    if (id === undefined || id === null) return // 通知：不回包
    Promise.resolve()
      .then(() => handleMethod(method, params))
      .then((result) => send({ jsonrpc: '2.0', id, result }))
      .catch((error) => send({
        jsonrpc: '2.0',
        id,
        error: {
          code: typeof error?.code === 'number' ? error.code : -32603,
          message: error?.message ?? String(error),
        },
      }))
  }

  return { send, dispatch }
}

/** 直接运行：起引擎（含每日定时抓取）+ transport。 */
export function main() {
  const handleMethod = createMethodHandler()
  createRpcTransport(handleMethod)
}

// `node server.mjs` 直接跑；被 import（测试）时不启动。
const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(process.argv[1]).href
if (invokedDirectly) main()
