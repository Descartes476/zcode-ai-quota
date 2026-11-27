/** 结果缓存：按 account id + 指纹存快照，避免每次 `/quota` 都打外部接口。 */

export function createCache(ttlMs) {
  /** @type {Map<string, {at:number, value:any}>} */
  const store = new Map()

  return {
    get(id, { now = Date.now() } = {}) {
      const entry = store.get(id)
      if (entry === undefined) return undefined
      if (now - entry.at > ttlMs) return undefined
      return { ...entry.value, cached: true, cachedAt: entry.at }
    },
    set(id, value) {
      store.set(id, { at: Date.now(), value })
      return value
    },
    clear(id) {
      if (id === undefined) store.clear()
      else store.delete(id)
    },
    ttlMs,
  }
}
