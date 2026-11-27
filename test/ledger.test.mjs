import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  businessDayKey,
  monthKey,
  nextBusinessDayStart,
  nextDayStart,
  nextMonthStart,
  periodUsage,
  readState,
  recordSample,
  startOfBusinessDay,
  startOfDay,
  startOfMonth,
  sumDailyTotals,
} from '../lib/ledger.js'

function tempPath() {
  return join(mkdtempSync(join(tmpdir(), 'ai-quota-ledger-')), 'state.json')
}

// 2026-11-04 12:00 本地时间
const NOON = new Date(2026, 10, 4, 12, 0, 0).getTime()
const DAY_START = startOfDay(NOON)
const MONTH_START = startOfMonth(NOON)

test('周期边界：自然日 / 自然月 / 下一个重置点', () => {
  assert.equal(new Date(DAY_START).getHours(), 0)
  assert.equal(new Date(MONTH_START).getDate(), 1)
  assert.equal(nextDayStart(NOON) - DAY_START, 24 * 3600 * 1000)
  const nextMonth = new Date(nextMonthStart(NOON))
  assert.equal(nextMonth.getMonth(), 11)
  assert.equal(nextMonth.getDate(), 1)
})

test('日增量 = 当天最后一次 − 第一次', () => {
  const samples = [
    { t: DAY_START, spend: 10 },
    { t: DAY_START + 3600_000, spend: 10.5 },
    { t: NOON, spend: 12.3 },
    { t: DAY_START - 3600_000, spend: 9 }, // 昨天，忽略
  ]
  const usage = periodUsage(samples, { since: DAY_START, now: NOON })
  assert.ok(Math.abs(usage.used - 2.3) < 1e-9)
  assert.equal(usage.truncated, false)
})

test('首次采样晚于周期起点时标记为不完整', () => {
  const samples = [
    { t: NOON - 3600_000, spend: 10 },
    { t: NOON, spend: 11 },
  ]
  const usage = periodUsage(samples, { since: DAY_START, now: NOON })
  assert.ok(Math.abs(usage.used - 1) < 1e-9)
  assert.equal(usage.truncated, true)
})

test('没有采样时返回 truncated 且没有 used', () => {
  const usage = periodUsage([], { since: DAY_START, now: NOON })
  assert.equal(usage.truncated, true)
  assert.equal(usage.used, undefined)
})

test('采样落盘后可读回，且按周期取增量', () => {
  const path = tempPath()
  recordSample('gw', { spend: 100, at: DAY_START, path })
  recordSample('gw', { spend: 105, at: NOON, path })
  const state = readState({ path })
  assert.equal(state.accounts.gw.samples.length, 2)

  const usage = periodUsage(state.accounts.gw.samples, { since: DAY_START, now: NOON })
  assert.equal(usage.used, 5)
})

test('坏文件 / 缺失文件都退回空状态', () => {
  assert.deepEqual(readState({ path: join(tmpdir(), 'nope-ai-quota-state.json') }), { accounts: {} })
  const path = tempPath()
  recordSample('x', { spend: 1, at: NOON, path })
  assert.equal(readState({ path }).accounts.x.samples.length, 1)
})

test('非法入参不写盘', () => {
  const path = tempPath()
  assert.deepEqual(recordSample('', { spend: 1, at: NOON, path }), [])
  assert.deepEqual(recordSample('gw', { spend: Number.NaN, at: NOON, path }), [])
  assert.deepEqual(readState({ path }), { accounts: {} })
})

// ---- 业务日（spendScope=day 的口径基础） ----

test('monthKey：本地 "YYYY-MM"，carryOver 靠它对月份', () => {
  assert.equal(monthKey(NOON), '2026-11')
  assert.equal(monthKey(new Date(2027, 0, 2).getTime()), '2027-01')
})

test('业务日边界：dayStartHour 之前算前一个业务日', () => {
  const early = new Date(2026, 10, 4, 7, 30).getTime()
  const late = new Date(2026, 10, 4, 9, 0).getTime()
  // 网关每天 08:00 刷新：07:30 还属于 11-03 的业务日。
  assert.equal(businessDayKey(early, 8), '2026-11-03')
  assert.equal(businessDayKey(late, 8), '2026-11-04')
  // 默认 0 点起算，退化为自然日。
  assert.equal(businessDayKey(early, 0), '2026-11-04')
  assert.equal(businessDayKey(early), '2026-11-04')

  const start = startOfBusinessDay(early, 8)
  assert.equal(new Date(start).getDate(), 3)
  assert.equal(new Date(start).getHours(), 8)
  const next = nextBusinessDayStart(early, 8)
  assert.equal(new Date(next).getDate(), 4)
  assert.equal(new Date(next).getHours(), 8)
  // 08:00 之后：起点就是今天 08:00，下一天是明天 08:00。
  const startLate = startOfBusinessDay(late, 8)
  assert.equal(new Date(startLate).getDate(), 4)
  assert.equal(new Date(nextBusinessDayStart(late, 8)).getDate(), 5)
})

test('sumDailyTotals：每天取最大值再求和，计数回退不抹成 0', () => {
  const now = NOON
  const d3 = new Date(2026, 10, 3, 10, 0).getTime()
  const d3Later = new Date(2026, 10, 3, 15, 0).getTime()
  const d3Rollback = new Date(2026, 10, 3, 16, 0).getTime() // 网关重启，计数回退
  const d4 = new Date(2026, 10, 4, 10, 0).getTime()
  const samples = [
    { t: d3, spend: 5 },
    { t: d3Later, spend: 7 },
    { t: d3Rollback, spend: 2 },
    { t: d4, spend: 3 },
  ]
  const { total, days } = sumDailyTotals(samples, { now, dayStartHour: 8 })
  assert.equal(days, 2)
  assert.ok(Math.abs(total - 10) < 1e-9, `3 日最大 7 + 4 日 3 = 10，实际 ${total}`)
})

test('sumDailyTotals：只算本月业务日，跨月样本与空数据都给 undefined', () => {
  const now = NOON
  // 上个月的样本：不算进本月。
  const lastMonth = new Date(2026, 9, 31, 12, 0).getTime()
  assert.equal(sumDailyTotals([{ t: lastMonth, spend: 5 }], { now }).total, undefined)
  // dayStartHour=8 时，11-01 07:00 的读数归属 10-31 的业务日 → 不算 11 月。
  const earlyFirst = new Date(2026, 10, 1, 7, 0).getTime()
  assert.equal(sumDailyTotals([{ t: earlyFirst, spend: 5 }], { now, dayStartHour: 8 }).total, undefined)
  // 未来样本忽略；空数据 → total undefined（渲染层显示 —，不能用 0 冒充）。
  assert.equal(sumDailyTotals([{ t: now + 3600_000, spend: 9 }], { now }).total, undefined)
  assert.deepEqual(sumDailyTotals([], { now }), { total: undefined, days: 0 })
  assert.deepEqual(sumDailyTotals(undefined, { now }), { total: undefined, days: 0 })
})
