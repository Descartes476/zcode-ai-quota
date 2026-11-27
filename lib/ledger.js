/**
 * 本地用量台账：网关只回一个「累计花费」计数器，没有按日/按月口径。
 *
 * 做法：每次查询把 (时间, 花费) 记一笔，用「今天/本月最后一次 − 第一次」求增量。
 * 局限：首次启用之前的花费没有基线，所以增量只能从第一次采样算起，报告里会写明。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { migrateFromDsh, statePath as zcodeStatePath, dshStatePath } from './paths.js'

const MAX_SAMPLES = 2000

export function statePath() {
  // ZCode 版数据根：<ZCODE_PLUGIN_DATA>/ai-quota/state.json；首次读取从 DSH 老数据迁移。
  const path = zcodeStatePath()
  migrateFromDsh(path, dshStatePath())
  return path
}

export function readState({ path = statePath() } = {}) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && typeof parsed.accounts === 'object'
      ? parsed
      : { accounts: {} }
  } catch {
    return { accounts: {} }
  }
}

export function writeState(state, { path = statePath() } = {}) {
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(state, null, 2), 'utf8')
    return true
  } catch {
    return false
  }
}

export function startOfDay(timestamp) {
  const date = new Date(timestamp)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

export function startOfMonth(timestamp) {
  const date = new Date(timestamp)
  date.setDate(1)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

/** 下一个自然日 / 自然月的起点。 */
export function nextDayStart(timestamp) {
  const date = new Date(startOfDay(timestamp))
  date.setDate(date.getDate() + 1)
  return date.getTime()
}

export function nextMonthStart(timestamp) {
  const date = new Date(startOfMonth(timestamp))
  date.setMonth(date.getMonth() + 1)
  return date.getTime()
}

/** 本地 "YYYY-MM"，carryOver 的生效月份就用它比较。 */
export function monthKey(timestamp) {
  const date = new Date(timestamp)
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}`
}

function clampHour(dayStartHour) {
  const hour = Number(dayStartHour)
  if (!Number.isFinite(hour)) return 0
  return Math.min(23, Math.max(0, Math.trunc(hour)))
}

/**
 * 业务日起点：dayStartHour=8 时，08:00 之前算前一个业务日（网关 08:00 才刷新计数）。
 * dayStartHour=0（默认）退化为自然日 00:00。
 */
export function startOfBusinessDay(timestamp, dayStartHour = 0) {
  const hour = clampHour(dayStartHour)
  const date = new Date(timestamp)
  if (date.getHours() < hour) date.setDate(date.getDate() - 1)
  date.setHours(hour, 0, 0, 0)
  return date.getTime()
}

/** 下一个业务日重置点：也是日额度窗口的重置时刻。 */
export function nextBusinessDayStart(timestamp, dayStartHour = 0) {
  const start = startOfBusinessDay(timestamp, dayStartHour)
  return startOfBusinessDay(start + 24 * 3600 * 1000, dayStartHour)
}

/** 业务日归属键（业务日起点的本地日期 "YYYY-MM-DD"）。 */
export function businessDayKey(timestamp, dayStartHour = 0) {
  const date = new Date(startOfBusinessDay(timestamp, dayStartHour))
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * spendScope='day' 的月用量：本月每个业务日取一个总数，再求和。
 *
 * 网关的计数器每天重置，所以「当天最后一次读数」就是当天的日总额；
 * 计数可能中途回退（网关重启），用当天最大值兜底，别把增量抹成 0 或负数。
 * 没有任何采样时 total 为 undefined——渲染层显示「—」，不能用 0 冒充完整数据。
 *
 * @returns {{total?: number, days: number}}
 */
export function sumDailyTotals(samples, { now = Date.now(), dayStartHour = 0 } = {}) {
  const month = monthKey(now)
  const perDay = new Map()
  for (const sample of Array.isArray(samples) ? samples : []) {
    if (!Number.isFinite(sample?.t) || !Number.isFinite(sample?.spend) || sample.t > now) continue
    const key = businessDayKey(sample.t, dayStartHour)
    if (!key.startsWith(month)) continue // 只统计本月的业务日
    const current = perDay.get(key)
    perDay.set(key, current === undefined ? sample.spend : Math.max(current, sample.spend))
  }
  if (perDay.size === 0) return { total: undefined, days: 0 }
  let total = 0
  for (const value of perDay.values()) total += value
  return { total, days: perDay.size }
}

/**
 * 从采样里算某个周期（今天/本月）的增量。
 * @returns {{used?: number, since?: number, truncated: boolean}}
 */
export function periodUsage(samples, { since, now, toleranceMs = 10 * 60 * 1000 } = {}) {
  const within = samples
    .filter((sample) => Number.isFinite(sample?.t) && Number.isFinite(sample?.spend))
    .filter((sample) => sample.t >= since && sample.t <= now)
    .sort((a, b) => a.t - b.t)
  if (within.length === 0) return { truncated: true }
  const first = within[0]
  const last = within[within.length - 1]
  return {
    used: Math.max(0, last.spend - first.spend),
    since: first.t,
    // 第一次采样晚于周期起点太多 → 这段增量不完整，界面要标注。
    truncated: first.t - since > toleranceMs,
  }
}

/** 追加一笔采样并落盘，返回该账户最新采样列表。 */
export function recordSample(accountId, { spend, at = Date.now(), path = statePath() } = {}) {
  if (typeof accountId !== 'string' || accountId === '' || !Number.isFinite(spend)) return []
  const state = readState({ path })
  state.accounts ??= {}
  const entry = state.accounts[accountId] ?? { samples: [] }
  const samples = Array.isArray(entry.samples) ? entry.samples : []
  samples.push({ t: at, spend })
  const cutoff = at - 40 * 24 * 3600 * 1000
  entry.samples = samples.filter((sample) => sample.t >= cutoff).slice(-MAX_SAMPLES)
  state.accounts[accountId] = entry
  writeState(state, { path })
  return entry.samples
}
