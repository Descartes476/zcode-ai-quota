/**
 * panel-host：给面板截图/目检用的本地宿主模拟器。
 *
 *   node test/panel-host.mjs            # http://127.0.0.1:8788
 *   node test/panel-host.mjs --dark
 *   node test/panel-host.mjs --port 9000
 *
 *   GET  /       假宿主（postMessage JSON-RPC 的宿主半区）
 *   GET  /panel  真实 ui/panel.html（iframe 进假宿主）
 *   POST /rpc    { method, params } → 真实 createMethodHandler 的结果
 *
 * 数据落在临时目录（ZCODE_PANEL_HOST_DATA 可改），无凭证时面板仍能用
 * snapshot/known 渲染出占位卡片，正好验证「未查询」态。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createMethodHandler } from '../server/server.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const PANEL_FILE = join(here, '..', 'ui', 'panel.html')

const args = process.argv.slice(2)
const dark = args.includes('--dark')
const portFlag = args.indexOf('--port')
const PORT = portFlag >= 0 ? Number(args[portFlag + 1]) : 8788
const dataDir = process.env.ZCODE_PANEL_HOST_DATA ?? mkdtempSync(join(tmpdir(), 'zcode-ai-quota-panel-'))

function panelHostPage(theme) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>panel-host（模拟宿主）</title>
<style>
  body{margin:0;background:#0d7377;min-height:100vh;display:flex;flex-direction:column;align-items:center;padding:24px;box-sizing:border-box;font-family:system-ui,sans-serif}
  .bar{color:#fff;font-size:13px;opacity:.9;margin-bottom:14px;display:flex;gap:16px;align-items:center}
  .bar a{color:#ffe66d}
  iframe{width:520px;height:720px;border:none;border-radius:14px;background:#eef0f3;box-shadow:0 12px 40px rgba(0,0,0,.35)}
  #log{color:#fff;font-size:11px;opacity:.75;margin-top:12px;max-width:520px;white-space:pre-wrap}
</style>
</head>
<body>
<div class="bar">
  <span>panel-host · theme=${theme} · 数据目录 <code>${dataDir}</code></span>
  <a href="/?theme=${theme === 'light' ? 'dark' : 'light'}">切主题</a>
</div>
<div id="panel-slot"></div>
<div id="log"></div>
<script>
'use strict'
var logEl = document.getElementById('log')
var THEME = ${JSON.stringify(theme)}
var frame = null

function log(text) {
  logEl.textContent = (logEl.textContent + '\\n' + text).slice(-2000)
}

// 先挂监听器、后创建 iframe：面板一加载就会发 ui/initialize，不能漏接。
window.addEventListener('message', function (event) {
  if (frame === null || event.source !== frame.contentWindow) return
  var data = event.data
  if (data === null || typeof data !== 'object') return
  log('← ' + JSON.stringify(data).slice(0, 200))
  if (data.id !== undefined && data.id !== null) {
    if (data.method === 'ui/initialize') {
      frame.contentWindow.postMessage({
        jsonrpc: '2.0', id: data.id,
        result: {
          hostContext: { theme: THEME },
          hostCapabilities: { experimental: { 'zcode/widgetState': true } }
        }
      }, '*')
      return
    }
    if (data.method === 'tools/call') {
      // method 也要带上：/rpc 靠它分发；返回体拆掉 {result}/{error} 壳。
      fetch('/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: data.method, params: data.params }) })
        .then(function (res) { return res.json() })
        .then(function (payload) {
          var message = payload.error !== undefined
            ? { jsonrpc: '2.0', id: data.id, error: payload.error }
            : { jsonrpc: '2.0', id: data.id, result: payload.result }
          frame.contentWindow.postMessage(message, '*')
        })
        .catch(function (error) {
          frame.contentWindow.postMessage({ jsonrpc: '2.0', id: data.id, error: { code: -32603, message: String(error) } }, '*')
        })
      return
    }
    frame.contentWindow.postMessage({ jsonrpc: '2.0', id: data.id, result: {} }, '*')
    return
  }
  if (data.method !== undefined) log('（通知）' + data.method)
})

frame = document.createElement('iframe')
frame.id = 'panel'
frame.src = '/panel'
frame.style.cssText = 'width:520px;height:720px;border:none;border-radius:14px;background:#eef0f3;box-shadow:0 12px 40px rgba(0,0,0,.35)'
document.getElementById('panel-slot').appendChild(frame)
</script>
</body>
</html>`
}

/** 起 mock litellm 网关（本进程的子进程），返回端口号。 */
async function startMockGateway() {
  const { spawn } = await import('node:child_process')
  const port = 18000 + Math.floor(Math.random() * 20000)
  const child = spawn(
    process.execPath,
    // 剥离测试运行器环境标记：mock 脚本靠它区分「被扫描」和「被测试 spawn」
    [join(here, 'mock-gateway.mjs'), String(port)],
    {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    },
  )
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('mock 网关启动超时')), 10000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (chunk.includes(`mock litellm :${port}`)) {
        clearTimeout(timer)
        resolve()
      }
    })
  })
  child.unref()
  return port
}

async function main() {
  // 这是手动运行的开发工具；被 node --test 扫到时直接退出。
  if (process.env.NODE_TEST_CONTEXT !== undefined && !args.includes('--serve')) {
    console.log('panel-host 是手动工具：请直接 `node test/panel-host.mjs` 运行（node --test 下跳过）。')
    process.exit(0)
  }
  if (!existsSync(PANEL_FILE)) {
    console.error(`找不到面板：${PANEL_FILE}`)
    process.exit(1)
  }
  const panelHtml = readFileSync(PANEL_FILE, 'utf8')
  // 默认对着本地 mock 网关跑真实引擎链路（面板数据由 mock 计数算出，不依赖真实凭证）；
  // --live 才切真实环境（自动发现 + 本机凭证）。
  const live = args.includes('--live')
  let accounts = []
  if (!live) {
    const mockPort = await startMockGateway()
    accounts = [
      {
        id: 'mock-gw',
        type: 'litellm',
        label: 'Mock 网关',
        baseURL: `http://127.0.0.1:${mockPort}`,
        apiKey: 'mock-key',
        currency: 'CNY',
        rate: 1,
        limits: { daily: 20, monthly: 150 },
        spendScope: 'day',
        dayStartHour: 8,
      },
    ]
  }
  const handleMethod = createMethodHandler({
    engineConfig: {
      snapshotPath: join(dataDir, 'last.json'),
      overridesPath: join(dataDir, 'overrides.json'),
      statePath: join(dataDir, 'state.json'),
      autoDiscover: live,
      accounts,
    },
    noCaptures: true,
  })

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    try {
      if (req.method === 'GET' && url.pathname === '/panel') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(panelHtml)
        return
      }
      if (req.method === 'POST' && url.pathname === '/rpc') {
        let body = ''
        for await (const chunk of req) body += chunk
        const { method, params } = JSON.parse(body || '{}')
        let payload
        try {
          payload = { result: await handleMethod(method, params) }
        } catch (error) {
          payload = { error: { code: typeof error?.code === 'number' ? error.code : -32603, message: error?.message ?? String(error) } }
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify(payload))
        return
      }
      if (req.method === 'GET') {
        const theme = url.searchParams.get('theme') === 'dark' || dark ? 'dark' : 'light'
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(panelHostPage(theme))
        return
      }
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not found')
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end(String(error?.stack ?? error))
    }
  })

  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${PORT}/?theme=${dark ? 'dark' : 'light'}`
  console.log(`panel-host 已启动：${url}`)
  console.log(`数据目录：${dataDir}（凭证走真实环境，点「全部查询」才会联网）`)
  if (!args.includes('--no-open')) {
    const command = process.platform === 'win32' ? 'cmd' : 'sh'
    const openArgs = process.platform === 'win32' ? ['/c', 'start', '', url] : ['-c', `open "${url}" || xdg-open "${url}"`]
    spawn(command, openArgs, { detached: true, stdio: 'ignore' }).unref()
  }
  console.log('Ctrl+C 退出。')
}

main()
