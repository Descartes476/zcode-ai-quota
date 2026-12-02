// node test/mock-gateway.mjs 8899
// 本地 mock litellm 网关：/key/info 403 逼出 chat 探测路径，x-litellm-key-spend 模拟计数增长。
// 家里访问不了公司网关，所有适配器回归测试与 panel-host 预览都用它。
import { createServer } from 'node:http'

// 被 node --test 当作测试文件扫描时直接退出（真正的测试在 mock-gateway.test.mjs，
// 由它手动 spawn 本文件并在子进程环境里剥掉 NODE_TEST_CONTEXT）。
if (process.env.NODE_TEST_CONTEXT !== undefined) process.exit(0)

const state = { spend: 3.28 } // 每次探测 +0.000002，模拟计数增长
const PORT = Number(process.argv[2] ?? 8899)

createServer((req, res) => {
  const url = new URL(req.url, 'http://x')
  res.setHeader('content-type', 'application/json')
  if (url.pathname === '/key/info') {
    // 虚拟 key 被拒 → 逼出探测路径
    res.writeHead(403)
    res.end(JSON.stringify({ error: { message: 'Virtual key is not allowed to call this route' } }))
  } else if (url.pathname === '/v1/models') {
    res.end(JSON.stringify({ data: [{ id: 'glm-5.3-flash' }, { id: 'kimi-k3.1-pro' }] }))
  } else if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
    state.spend = Math.round((state.spend + 0.000002) * 1e8) / 1e8
    res.setHeader('x-litellm-key-spend', String(state.spend))
    res.setHeader('x-litellm-response-cost', '1.9125e-06')
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'pong' } }] }))
  } else {
    res.writeHead(404)
    res.end('{}')
  }
  console.log(req.method, req.url)
}).listen(PORT, '127.0.0.1', () => console.log(`mock litellm :${PORT}`))
