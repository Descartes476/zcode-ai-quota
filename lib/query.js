/** 查询编排：并发跑所有适配器，失败隔离开，结果带缓存。 */
import { getAdapter } from '../adapters/index.js'
import { failResult } from './result.js'

function withIdentity(result, account) {
  return {
    ...result,
    id: account.id,
    label: typeof account.label === 'string' && account.label !== '' ? account.label : account.id,
    type: account.type,
  }
}

export async function queryOne(account, options = {}) {
  const adapter = getAdapter(account?.type)
  if (adapter === undefined) {
    return withIdentity(
      failResult({ code: 'unknown-type', message: `未知 provider 类型：${account?.type}` }),
      account,
    )
  }
  try {
    return withIdentity(await adapter.query(account, options), account)
  } catch (error) {
    return withIdentity(
      failResult({
        code: error?.code ?? 'adapter-crash',
        message: `适配器异常：${error?.message ?? String(error)}`,
      }),
      account,
    )
  }
}

/**
 * @param {Array} accounts
 * @param {{cache?: any, refresh?: boolean, timeoutMs?: number, request?: Function}} options
 */
export async function queryAll(accounts, { cache, refresh = false, timeoutMs = 15000, request } = {}) {
  return Promise.all(
    accounts.map(async (account) => {
      if (!refresh && cache !== undefined) {
        const hit = cache.get(account.id)
        if (hit !== undefined) return hit
      }
      const result = await queryOne(account, { timeoutMs, request })
      if (cache !== undefined) cache.set(account.id, result)
      return result
    }),
  )
}
