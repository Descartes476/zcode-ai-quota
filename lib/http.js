/** 极小的 HTTP 封装：超时、JSON 解析、网络错误归一化、响应头小写化。 */

export class HttpError extends Error {
  constructor(message, { code = 'network-error', status, cause } = {}) {
    super(message)
    this.name = 'HttpError'
    this.code = code
    this.status = status
    if (cause !== undefined) this.cause = cause
  }
}

function lowerCaseHeaders(headers) {
  const out = {}
  if (headers === undefined || headers === null) return out
  for (const [key, value] of headers) out[String(key).toLowerCase()] = value
  return out
}

/**
 * @returns {Promise<{status:number, ok:boolean, headers:Record<string,string>, text:string, json:any, latencyMs:number}>}
 */
export async function fetchJson(url, { method = 'GET', headers = {}, body, timeoutMs = 15000 } = {}) {
  const started = Date.now()
  const signal = AbortSignal.timeout(Math.max(1000, timeoutMs))
  let response
  try {
    response = await fetch(url, { method, headers, body, signal })
  } catch (error) {
    const name = error?.name ?? ''
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new HttpError(`请求超时（${timeoutMs}ms）：${url}`, { code: 'timeout', cause: error })
    }
    throw new HttpError(`网络错误：${error?.message ?? String(error)}`, { code: 'network-error', cause: error })
  }

  const text = await response.text()
  let json
  try {
    json = text === '' ? undefined : JSON.parse(text)
  } catch {
    json = undefined
  }
  return {
    status: response.status,
    ok: response.ok,
    headers: lowerCaseHeaders(response.headers),
    text,
    json,
    latencyMs: Date.now() - started,
  }
}
