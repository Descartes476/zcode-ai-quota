/**
 * 极小的 HTTP 封装：超时、JSON 解析、网络错误归一化、响应头小写化。
 *
 * 刻意用 node:http/https 而不是全局 fetch：桌面宿主会给插件进程注入 fetch 补丁
 * （网络捕获/代理），补丁在特定环境下抛 "The 'listener' argument must be of type
 * function"。原生 http 模块不经过这些补丁，在任何宿主（CLI / Electron /
 * ELECTRON_RUN_AS_NODE）里行为完全一致。注意：node 原生 http 不走系统代理环境变量，
 * provider 端点（DeepSeek / Z.ai / 网关）都是可以直连的。
 */
import http from 'node:http'
import https from 'node:https'

export class HttpError extends Error {
  constructor(message, { code = 'network-error', status, cause } = {}) {
    super(message)
    this.name = 'HttpError'
    this.code = code
    this.status = status
    if (cause !== undefined) this.cause = cause
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const MAX_REDIRECTS = 3

/** 单次请求：resolve({status, headers, text})，reject(HttpError)。 */
function requestOnce(urlStr, { method, headers, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr)
    const transport = url.protocol === 'http:' ? http : https
    const req = transport.request(
      url,
      {
        method,
        headers: { ...headers, ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }) },
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            // 与 fetch 一致：响应头统一小写键。
            headers: Object.fromEntries(
              Object.entries(res.headers).map(([key, value]) => [
                key.toLowerCase(),
                Array.isArray(value) ? value.join(', ') : String(value),
              ]),
            ),
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        )
        res.on('error', (error) => reject(new HttpError(`网络错误：${error.message}`, { code: 'network-error', cause: error })))
      },
    )
    const passThrough = (error) => {
      // 超时打点 destroy 出来的 HttpError 直接透传（保留 code=timeout），其余归一化。
      if (error instanceof HttpError) return reject(error)
      reject(new HttpError(`网络错误：${error.message}`, { code: 'network-error', cause: error }))
    }
    req.on('error', passThrough)
    req.setTimeout(timeoutMs, () => {
      req.destroy(new HttpError(`请求超时（${timeoutMs}ms）：${urlStr}`, { code: 'timeout' }))
    })
    if (body !== undefined) req.write(body)
    req.end()
  })
}

/**
 * @returns {Promise<{status:number, ok:boolean, headers:Record<string,string>, text:string, json:any, latencyMs:number}>}
 * 3xx 跟随重定向（最多 3 次；301/302/303 改写为 GET）。
 */
export async function fetchJson(url, { method = 'GET', headers = {}, body, timeoutMs = 15000 } = {}) {
  const started = Date.now()
  let currentUrl = url
  let currentMethod = method
  let currentBody = body
  for (let redirects = 0; ; redirects++) {
    let response
    try {
      response = await requestOnce(currentUrl, { method: currentMethod, headers, body: currentBody, timeoutMs })
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(`网络错误：${error?.message ?? String(error)}`, { code: 'network-error', cause: error })
    }
    if (REDIRECT_STATUSES.has(response.status) && redirects < MAX_REDIRECTS) {
      const location = response.headers.location
      if (location !== undefined && location !== '') {
        currentUrl = new URL(location, currentUrl).toString()
        if (response.status === 303 || (response.status !== 307 && response.status !== 308 && currentMethod !== 'HEAD')) {
          currentMethod = 'GET'
          currentBody = undefined
        }
        continue
      }
    }
    let json
    try {
      json = response.text === '' ? undefined : JSON.parse(response.text)
    } catch {
      json = undefined
    }
    return {
      status: response.status,
      ok: response.status >= 200 && response.status < 300,
      headers: response.headers,
      text: response.text,
      json,
      latencyMs: Date.now() - started,
    }
  }
}
