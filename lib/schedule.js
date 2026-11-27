/**
 * 每日定时抓取的纯调度逻辑：解析 "HH:MM"、算下一次/上一次触发点、判断是否错过了要补抓。
 *
 * 拆成纯函数是为了好测：真正的 setTimeout 在 index.js 里，只有几行胶水。
 */
import { nextBusinessDayStart } from './ledger.js'

/** "HH:MM" → { hour, minute }；格式或数值非法时返回 undefined。 */
export function parseTimeOfDay(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim())
  if (match === null) return undefined
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour > 23 || minute > 59) return undefined
  return { hour, minute }
}

/** 今天这个 HH:MM 的时刻；已经过了就是明天同一时刻。 */
export function nextOccurrence(value, now = Date.now()) {
  const parsed = parseTimeOfDay(value)
  if (parsed === undefined) return undefined
  const date = new Date(now)
  date.setHours(parsed.hour, parsed.minute, 0, 0)
  if (date.getTime() <= now) date.setDate(date.getDate() + 1)
  return date.getTime()
}

/** 最近一次已经发生的 HH:MM（今天没到就算昨天同一时刻）。 */
export function lastOccurrence(value, now = Date.now()) {
  const parsed = parseTimeOfDay(value)
  if (parsed === undefined) return undefined
  const date = new Date(now)
  date.setHours(parsed.hour, parsed.minute, 0, 0)
  if (date.getTime() > now) date.setDate(date.getDate() - 1)
  return date.getTime()
}

/**
 * 启动补抓判断：错过了最近一次 captureAt、且业务日还没重置、这个点也没抓过。
 *
 * 场景：网关每天 08:00 重置日计数（dayStartHour=8）、20:00 该抓一次；
 * 机器 20:00 没开机、23:00 才启动 —— 计数器还挂着今天的值，立刻补抓一次正好。
 * 一旦过了下一个重置点（次日 08:00），值被网关抹掉，补抓就没有意义了。
 *
 * @returns {boolean} true = 应该立即补抓
 */
export function catchUpDue({ captureAt, dayStartHour = 0, now = Date.now(), lastCapturedAt } = {}) {
  const missed = lastOccurrence(captureAt, now)
  if (missed === undefined) return false
  const resetAt = nextBusinessDayStart(missed, dayStartHour)
  if (now >= resetAt) return false
  if (Number.isFinite(Number(lastCapturedAt)) && Number(lastCapturedAt) >= missed) return false
  return true
}
