// MCP server：initialize 回显 / 工具清单（_meta.ui）/ 资源 / 工具调用 / stdio 帧协议
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  PANEL_MIME,
  PANEL_URI,
  buildTools,
  createMethodHandler,
} from '../server/server.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const SERVER_FILE = join(here, '..', 'server', 'server.mjs')

const deepseekBalance = readFileSync(new URL('./fixtures/deepseek-balance.json', import.meta.url), 'utf8')

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'zcode-aq-server-'))
}

/** handler + 注入 request（不联网），数据目录全部指向临时位置。 */
function handlerWith() {
  const root = tempRoot()
  // 假 request：deepseek 官方余额接口（fetch 形状，headers 为小写键对象）
  const request = async (url) => {
    const isDeepseek = String(url).includes('api.deepseek.com')
    const text = isDeepseek ? deepseekBalance : '{}'
    return {
      ok: true,
      status: 200,
      headers: { 'content-type': 'application/json' },
      text,
      json: text === '{}' ? {} : JSON.parse(text),
      latencyMs: 1,
    }
  }
  return createMethodHandler({
    request,
    engineConfig: {
      autoDiscover: false,
      accounts: [{ id: 'deepseek', type: 'deepseek', label: 'DeepSeek 官方', apiKey: 'test-key' }],
      snapshotPath: join(root, 'last.json'),
      overridesPath: join(root, 'overrides.json'),
      statePath: join(root, 'state.json'),
    },
    noCaptures: true,
  })
}

test('initialize：回显客户端 protocolVersion', async () => {
  const handle = handlerWith()
  const result = await handle('initialize', { protocolVersion: '2026-01-26' })
  assert.equal(result.protocolVersion, '2026-01-26')
  assert.equal(result.serverInfo.name, 'zcode-ai-quota')
  assert.ok(result.capabilities.tools !== undefined)
  assert.ok(result.capabilities.resources !== undefined)
  await assert.rejects(() => handle('no/such', {}), (error) => error.code === -32601)
  assert.deepEqual(await handle('ping', {}), {})
})

test('tools/list：5 个工具，全部带 _meta.ui（surface: quota）', async () => {
  const handle = handlerWith()
  const { tools } = await handle('tools/list', {})
  assert.deepEqual(tools.map((t) => t.name), [
    'quota_report', 'quota_snapshot', 'quota_refresh_one', 'quota_refresh_all', 'quota_correct_monthly',
  ])
  for (const tool of tools) {
    assert.equal(tool._meta.ui.resourceUri, PANEL_URI)
    assert.equal(tool._meta.ui.surface, 'quota')
    assert.deepEqual(tool._meta.ui.visibility, ['model', 'app'])
  }
})

test('resources：面板 HTML ≤64KB，mimeType 带 mcp-app profile', async () => {
  const handle = handlerWith()
  const { resources } = await handle('resources/list', {})
  assert.equal(resources[0].uri, PANEL_URI)
  const read = await handle('resources/read', { uri: PANEL_URI })
  const content = read.contents[0]
  assert.equal(content.mimeType, PANEL_MIME)
  assert.ok(content.text.includes('ui/initialize'))
  assert.ok(content.text.includes('quota_snapshot'), '面板数据源是 quota_snapshot')
  assert.ok(content.text.includes('修正'), '月额度修正入口在面板里')
  assert.ok(Buffer.byteLength(content.text) <= 64 * 1024, `实际 ${Buffer.byteLength(content.text)}`)
  await assert.rejects(() => handle('resources/read', { uri: 'ui://other/x.html' }), (error) => error.code === -32602)
})

test('tools/call：snapshot → refresh_all → refresh_one → report 全链路', async () => {
  const handle = handlerWith()
  await handle('initialize', {})

  const snap1 = await handle('tools/call', { name: 'quota_snapshot', arguments: {} })
  assert.equal(snap1.structuredContent.generatedAt, null)
  assert.equal(snap1.structuredContent.known.length, 1)

  const refreshed = await handle('tools/call', { name: 'quota_refresh_all', arguments: {} })
  assert.match(refreshed.content[0].text, /1\/1/)
  assert.equal(refreshed.structuredContent.okCount, 1)
  assert.equal(refreshed.structuredContent.accounts[0].mode, 'metered')

  const one = await handle('tools/call', { name: 'quota_refresh_one', arguments: { id: 'deepseek' } })
  assert.equal(one.structuredContent.id, 'deepseek')

  const report = await handle('tools/call', { name: 'quota_report', arguments: {} })
  assert.match(report.content[0].text, /DeepSeek 官方/)
  assert.match(report.content[0].text, /计量/)

  const snap2 = await handle('tools/call', { name: 'quota_snapshot', arguments: {} })
  assert.equal(snap2.structuredContent.okCount, 1)

  const unknown = await handle('tools/call', { name: 'quota_refresh_one', arguments: { id: 'nope' } })
  assert.equal(unknown.isError, true)
  assert.match(unknown.content[0].text, /nope/)
})

test('tools/call：quota_correct_monthly 的非法金额走 isError 文本', async () => {
  const handle = handlerWith()
  await handle('initialize', {})
  const bad = await handle('tools/call', { name: 'quota_correct_monthly', arguments: { id: 'deepseek', monthly: -1 } })
  assert.equal(bad.isError, true)
  assert.match(bad.content[0].text, /正数/)
  await assert.rejects(() => handle('tools/call', { name: 'nope', arguments: {} }), (error) => error.code === -32602)
})

// ---- stdio 帧协议：真实子进程 ----

function startServer(env) {
  const child = spawn(process.execPath, [SERVER_FILE], {
    env: {
      ...process.env,
      ZCODE_PLUGIN_DATA: env.data,
      ZCODE_WORKSPACE_ROOT: env.workspace,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const lines = []
  let buffer = ''
  let nextId = 0
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line === '') continue
      lines.push(JSON.parse(line))
    }
  })
  child.stderr.on('data', () => {})

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  async function waitFor(predicate, { timeoutMs = 8000, stepMs = 10 } = {}) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const found = lines.find(predicate)
      if (found !== undefined) return found
      if (Date.now() > deadline) throw new Error('等待响应超时')
      await sleep(stepMs)
    }
  }

  async function request(method, params) {
    const id = ++nextId
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    return waitFor((message) => message.id === id)
  }

  return { child, lines, request, waitFor }
}

test('stdio：initialize 回显、坏 JSON -32700、通知不回包、未知方法 -32601', async () => {
  const root = tempRoot()
  const server = startServer({ data: root, workspace: join(root, 'ws') })
  try {
    const init = await server.request('initialize', { protocolVersion: '2025-06-18' })
    assert.equal(init.result.protocolVersion, '2025-06-18')

    const afterInit = server.lines.length
    server.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'ui/notifications/initialized' })}\n`)
    server.child.stdin.write('{ 不是 JSON\n')
    const parseError = await server.waitFor((message) => message.id === null)
    assert.equal(parseError.error.code, -32700)
    // 给通知一点时间：不该有额外回包
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(server.lines.length, afterInit + 1, '通知不能产生回包')

    const unknown = await server.request('bogus/method', {})
    assert.equal(unknown.error.code, -32601)
  } finally {
    server.child.stdin.end()
    await new Promise((resolve) => server.child.once('exit', resolve))
  }
})

test('stdio：数据写在 ZCODE_PLUGIN_DATA/ai-quota 下', async () => {
  const root = tempRoot()
  // 预置 config：关掉自动发现、无账户 —— 子进程不做任何外部请求。
  mkdirSync(join(root, 'ai-quota'), { recursive: true })
  writeFileSync(join(root, 'ai-quota', 'config.json'), JSON.stringify({ autoDiscover: false, accounts: [] }), 'utf8')
  const server = startServer({ data: root, workspace: join(root, 'ws') })
  try {
    await server.request('initialize', {})
    const refreshed = await server.request('tools/call', { name: 'quota_refresh_all', arguments: {} })
    assert.match(refreshed.result.content[0].text, /0\/0/)
    assert.equal(existsSync(join(root, 'ai-quota', 'last.json')), true, '快照落在 <ZCODE_PLUGIN_DATA>/ai-quota/last.json')
  } finally {
    server.child.stdin.end()
    await new Promise((resolve) => server.child.once('exit', resolve))
  }
})

test('buildTools 的 schema 是合法结构', () => {
  const tools = buildTools()
  assert.equal(tools.length, 5)
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object')
    for (const prop of Object.values(tool.inputSchema.properties)) {
      assert.ok(prop.type !== undefined || prop.enum !== undefined)
    }
  }
})
