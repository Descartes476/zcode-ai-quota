// 每日定时抓取的纯调度逻辑：解析、下一次/上一次触发点、启动补抓判断。
import test from 'node:test'
import assert from 'node:assert/strict'

import { catchUpDue, lastOccurrence, nextOccurrence, parseTimeOfDay } from '../lib/schedule.js'

// 2026-11-04（周三）本地时间
const NOON = new Date(2026, 10, 4, 12, 0, 0).getTime()

test('parseTimeOfDay：只认 0-23:0-59', () => {
  assert.deepEqual(parseTimeOfDay(' 08:05 '), { hour: 8, minute: 5 })
  assert.deepEqual(parseTimeOfDay('23:59'), { hour: 23, minute: 59 })
  assert.equal(parseTimeOfDay('24:00'), undefined)
  assert.equal(parseTimeOfDay('8:60'), undefined)
  assert.equal(parseTimeOfDay('0800'), undefined)
  assert.equal(parseTimeOfDay(''), undefined)
  assert.equal(parseTimeOfDay(undefined), undefined)
  assert.equal(parseTimeOfDay(null), undefined)
})

test('nextOccurrence：今天没到用今天，过了用明天', () => {
  const todayEvening = new Date(2026, 10, 4, 20, 0, 0).getTime()
  const tomorrowEvening = new Date(2026, 10, 5, 20, 0, 0).getTime()
  assert.equal(nextOccurrence('20:00', new Date(2026, 10, 4, 9, 0).getTime()), todayEvening)
  assert.equal(nextOccurrence('20:00', new Date(2026, 10, 4, 20, 0, 30).getTime()), tomorrowEvening)
  assert.equal(nextOccurrence('nope', NOON), undefined)
})

test('lastOccurrence：今天没到就算昨天同一时刻', () => {
  const yesterdayEvening = new Date(2026, 10, 3, 20, 0, 0).getTime()
  const todayEvening = new Date(2026, 10, 4, 20, 0, 0).getTime()
  assert.equal(lastOccurrence('20:00', new Date(2026, 10, 4, 9, 0).getTime()), yesterdayEvening)
  assert.equal(lastOccurrence('20:00', new Date(2026, 10, 4, 21, 0).getTime()), todayEvening)
  assert.equal(lastOccurrence('bad', NOON), undefined)
})

test('catchUpDue：错过最近一次 captureAt 且业务日未重置才补', () => {
  // 网关每天 08:00 重置日计数、20:00 该抓一次；23:00 才启动 → 计数器还挂着今天的值。
  const lateSameDay = new Date(2026, 10, 4, 23, 0, 0).getTime()
  assert.equal(catchUpDue({ captureAt: '20:00', dayStartHour: 8, now: lateSameDay }), true)

  // 这个点已经抓过（>= 20:00）→ 不重复。
  const capturedAt2015 = new Date(2026, 10, 4, 20, 15, 0).getTime()
  assert.equal(
    catchUpDue({ captureAt: '20:00', dayStartHour: 8, now: lateSameDay, lastCapturedAt: capturedAt2015 }),
    false,
  )

  // 业务日已重置（次日 08:00 之后）→ 值被网关抹掉，补抓没有意义。
  const nextDayMorning = new Date(2026, 10, 5, 9, 0, 0).getTime()
  assert.equal(catchUpDue({ captureAt: '20:00', dayStartHour: 8, now: nextDayMorning }), false)

  // dayStartHour=0（默认）：午夜一过就不能补了。
  const afterMidnight = new Date(2026, 10, 5, 0, 30, 0).getTime()
  assert.equal(catchUpDue({ captureAt: '20:00', dayStartHour: 0, now: afterMidnight }), false)
  const beforeMidnight = new Date(2026, 10, 4, 23, 0, 0).getTime()
  assert.equal(catchUpDue({ captureAt: '20:00', dayStartHour: 0, now: beforeMidnight }), true)

  // captureAt 还没到过（启动在 09:00，抓取定在 20:00）→ 没有错过的点。
  const morning = new Date(2026, 10, 4, 9, 0, 0).getTime()
  assert.equal(catchUpDue({ captureAt: '20:00', dayStartHour: 8, now: morning }), false)

  // captureAt 非法 → 永不补。
  assert.equal(catchUpDue({ captureAt: 'nope', now: lateSameDay }), false)
})
