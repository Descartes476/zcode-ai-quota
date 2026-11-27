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

/** 演示快照：三张典型卡片（预付余额 / 订阅制窗口 / 网关预算 + 月额度修正入口）。 */
function seedDemoSnapshot() {
  const file = join(dataDir, 'last.json')
  if (existsSync(file)) return
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(file, JSON.stringify({
    ok: true,
    generatedAt: Date.now(),
    okCount: 3,
    accounts: [
      {
        id: 'deepseek-account', label: 'DeepSeek 账号', type: 'deepseek-account', ok: true,
        mode: 'metered', confidence: 0.95,
        balance: { kind: 'prepaid', currency: 'CNY', amount: 46.65, granted: 37.94, toppedUp: 8.71, available: true, spent: 124.26 },
        windows: [], plan: null, credits: [], warnings: [], error: null, owner: 'DK', cached: false,
      },
      {
        id: 'glm-coding-cn', label: 'GLM Coding（国内）', type: 'zai-coding', ok: true,
        mode: 'coding-plan', confidence: 0.98,
        balance: null,
        windows: [
          { label: '周窗口', used: 8897, limit: 10000, percent: 88.97, unitLabel: '学分', summary: '8,897 / 10,000 学分', resetAt: Date.now() + 5 * 86400_000 },
          { label: '5 小时窗口', used: 2004, limit: 2000, percent: 100.2, unitLabel: '学分', summary: '2,004 / 2,000 学分', resetAt: Date.now() + 5400_000 },
        ],
        plan: { name: 'GLM Coding Lite', tier: 'lite', cycle: 'quarterly', renewAt: '2026-12-28', status: 'VALID' },
        credits: [], warnings: [], error: null, cached: false,
      },
      {
        id: 'company-gw', label: '公司AI网关', type: 'litellm', ok: true,
        mode: 'metered', confidence: 0.92,
        balance: { kind: 'budget', currency: 'CNY', amount: 23.62, limit: 999999, unlimited: true, native: { currency: 'USD', amount: 3.28 }, rate: 7.2 },
        windows: [
          { label: '日额度', used: undefined, limit: 20, percent: undefined, summary: '— / ¥20.00' },
          { label: '月额度', used: 23.62, limit: 150, percent: 15.7, summary: '¥23.62 / ¥150.00', resetAt: Date.now() + 4 * 86400_000 },
        ],
        plan: null, credits: [],
        warnings: ['/key/info 不可用（HTTP 403），改用 chat 响应头估算', '通过 chat 探测（模型 kimi-k2）读取，该次成本 0.00002'],
        error: null, usageUrl: 'https://example.com/usage', cached: true,
      },
    ],
    known: [
      { id: 'deepseek-account', label: 'DeepSeek 账号', type: 'deepseek-account', manualOnly: false },
      { id: 'glm-coding-cn', label: 'GLM Coding（国内）', type: 'zai-coding', manualOnly: false },
      { id: 'company-gw', label: '公司AI网关', type: 'litellm', manualOnly: true },
    ],
    cached: true,
  }, null, 2), 'utf8')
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
  if (process.env.ZCODE_PANEL_HOST_LIVE !== '1') seedDemoSnapshot()
  const handleMethod = createMethodHandler({
    engineConfig: {
      snapshotPath: join(dataDir, 'last.json'),
      overridesPath: join(dataDir, 'overrides.json'),
      statePath: join(dataDir, 'state.json'),
      // live 目检默认不自动发现（避免截图依赖本机凭证）；想看真实数据就开 ZCODE_PANEL_HOST_LIVE=1。
      // 演示账户让 known/修正链路有真实目标（刷新会失败在凭证上，不影响渲染）。
      autoDiscover: process.env.ZCODE_PANEL_HOST_LIVE === '1',
      accounts: process.env.ZCODE_PANEL_HOST_LIVE === '1' ? [] : [
        { id: 'deepseek-account', type: 'deepseek-account', label: 'DeepSeek 账号' },
        { id: 'glm-coding-cn', type: 'zai-coding', label: 'GLM Coding（国内）', apiKey: 'demo-key' },
        { id: 'company-gw', type: 'litellm', label: '公司AI网关', apiKey: 'demo-key', manualOnly: true },
      ],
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
