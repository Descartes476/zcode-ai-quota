// lib/http.js（node:http/https 实现）的行为测试：不再 stub 全局 fetch——
// 桌面宿主会给插件进程注入 fetch 补丁，正因如此 http.js 才改成原生 http。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { fetchJson, HttpError } from '../lib/http.js'

async function listen(handler) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  return { server, base }
}

test('fetchJson：status/ok/小写响应头/json 解析/latencyMs', async () => {
  const { server, base } = await listen((req, res) => {
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('X-Custom-Id', 'abc')
    res.end(JSON.stringify({ code: 0, data: { balance: 42.1 } }))
  })
  try {
    const res = await fetchJson(`${base}/user/balance`, { headers: { authorization: 'Bearer k' } })
    assert.equal(res.status, 200)
    assert.equal(res.ok, true)
    assert.equal(res.headers['content-type'], 'application/json')
    assert.equal(res.headers['x-custom-id'], 'abc')
    assert.equal(res.json.data.balance, 42.1)
    assert.ok(Number.isFinite(res.latencyMs))
  } finally {
    server.close()
  }
})

test('fetchJson：跟随 301 重定向并把方法改写为 GET', async () => {
  const methods = []
  const { server, base } = await listen((req, res) => {
    methods.push(req.method)
    if (req.url === '/old') {
      res.writeHead(301, { location: '/new' })
      res.end()
    } else {
      res.setHeader('content-type', 'application/json')
      res.end('{"moved":true}')
    }
  })
  try {
    const res = await fetchJson(`${base}/old`, { method: 'POST', body: '{"a":1}' })
    assert.equal(res.status, 200)
    assert.equal(res.json.moved, true)
    assert.deepEqual(methods, ['POST', 'GET'], '301 后改写为 GET')
  } finally {
    server.close()
  }
})

test('fetchJson：超时抛 HttpError code=timeout', async () => {
  const { server, base } = await listen((req, res) => {
    // 故意不响应
  })
  try {
    await assert.rejects(
      () => fetchJson(`${base}/slow`, { timeoutMs: 300 }),
      (error) => error instanceof HttpError && error.code === 'timeout',
    )
  } finally {
    server.close()
  }
})

test('fetchJson：连接拒绝抛 HttpError code=network-error', async () => {
  // 1..1023 需要管理员权限，挑一个大概率没人监听的高位端口
  await assert.rejects(
    () => fetchJson('http://127.0.0.1:59999/nope', { timeoutMs: 2000 }),
    (error) => error instanceof HttpError && error.code === 'network-error',
  )
})

test('fetchJson：非 JSON 响应 → json 为 undefined、text 保留', async () => {
  const { server, base } = await listen((req, res) => {
    res.end('plain text not json')
  })
  try {
    const res = await fetchJson(`${base}/`)
    assert.equal(res.json, undefined)
    assert.equal(res.text, 'plain text not json')
    assert.equal(res.ok, true)
  } finally {
    server.close()
  }
})
