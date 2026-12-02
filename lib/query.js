/** 查询编排：并发跑所有适配器，失败隔离开，结果带缓存。 */
import { getAdapter } from '../adapters/index.js'
import { accountFingerprint } from './fingerprint.js'
import { failResult } from './result.js'

function withIdentity(result, account) {
  return {
    ...result,
    id: account.id,
    label: typeof account.label === 'string' && account.label !== '' ? account.label : account.id,
    type: account.type,
    // 查询时的配置指纹：快照读取端据此判断这条结果还算不算数（见 lib/fingerprint.js）。
    configHash: accountFingerprint(account),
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
 * @param {{cache?: any, refresh?: boolean, timeoutMs?: number, request?: Function, statePath?: string}} options
 *   statePath：台账采样文件路径，透传给适配器（litellm 采样用它）；不传 = 默认数据目录。
 */
export async function queryAll(accounts, { cache, refresh = false, timeoutMs = 15000, request, statePath } = {}) {
  return Promise.all(
    accounts.map(async (account) => {
      if (!refresh && cache !== undefined) {
        const hit = cache.get(account.id)
        if (hit !== undefined) return hit
      }
      const result = await queryOne(account, { timeoutMs, request, statePath })
      if (cache !== undefined) cache.set(account.id, result)
      return result
    }),
  )
}
