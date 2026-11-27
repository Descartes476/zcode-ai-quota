import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import * as deepseek from '../adapters/deepseek.js'
import * as litellm from '../adapters/litellm.js'
import * as zai from '../adapters/zai-coding.js'
import { startOfMonth } from '../lib/ledger.js'

// 2026-11-04 12:00 本地时间
const NOON = new Date(2026, 10, 4, 12, 0, 0).getTime()

const zaiQuota = JSON.parse(readFileSync(new URL('./fixtures/zai-quota.json', import.meta.url)))
const deepseekBalance = JSON.parse(readFileSync(new URL('./fixtures/deepseek-balance.json', import.meta.url)))
const litellmKeyInfo = JSON.parse(readFileSync(new URL('./fixtures/litellm-keyinfo.json', import.meta.url)))

/** 按 "METHOD url" 或 url 路由的假 fetch；未命中直接抛错，避免静默走真网络。 */
function route(map) {
  return async (url, options = {}) => {
    const method = options.method ?? 'GET'
    const entry = map[`${method} ${url}`] ?? map[url]
    if (entry === undefined) throw Object.assign(new Error(`unexpected request: ${method} ${url}`), { code: 'unexpected' })
    const value = typeof entry === 'function' ? entry(options) : entry
    return { status: 200, ok: true, headers: {}, text: '', latencyMs: 3, ...value }
  }
}

const zaiAccount = {
  id: 'glm',
  type: 'zai-coding',
  baseURL: 'https://open.bigmodel.cn',
  apiKey: 'test-key',
}

test('zai：正常返回两个窗口 + 套餐', async () => {
  const request = route({
    'https://open.bigmodel.cn/api/monitor/usage/quota/limit': { json: zaiQuota },
    'https://open.bigmodel.cn/api/biz/subscription/list': {
      json: {
        success: true,
        data: [
          {
            productName: 'GLM Coding Lite',
            status: 'VALID',
            billingCycle: 'quarterly',
            nextRenewTime: '2026-12-28',
          },
        ],
      },
    },
  })
  const result = await zai.query(zaiAccount, { request })
  assert.equal(result.ok, true)
  assert.equal(result.mode, 'coding-plan')
  assert.equal(result.windows.length, 2)
  assert.equal(result.windows[0].limit, 10000)
  // unit 6/number 1 是周额度：nextResetTime 只是下个周的刷新点，不代表「1 天」。
  assert.equal(result.windows[0].label, '周窗口')
  assert.equal(result.windows[1].label, '5 小时窗口')
  assert.equal(result.plan.name, 'GLM Coding Lite')
  assert.equal(result.plan.renewAt, '2026-12-28')
})

test('zai：success=false 时给出「未绑定套餐」而不是崩溃', async () => {
  const request = route({
    'https://open.bigmodel.cn/api/monitor/usage/quota/limit': {
      json: { success: false, msg: '无可用套餐' },
    },
    'https://open.bigmodel.cn/api/biz/subscription/list': { json: { success: true, data: [] } },
  })
  const result = await zai.query(zaiAccount, { request })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'no-plan')
})

test('zai：401 归因为凭证问题', async () => {
  const request = route({
    'https://open.bigmodel.cn/api/monitor/usage/quota/limit': { status: 401, ok: false, text: 'unauthorized' },
    'https://open.bigmodel.cn/api/biz/subscription/list': { status: 401, ok: false },
  })
  const result = await zai.query(zaiAccount, { request })
  assert.equal(result.error.code, 'auth')
})

test('deepseek：解析预付余额并判定计量', async () => {
  const request = route({ 'https://api.deepseek.com/user/balance': { json: deepseekBalance } })
  const result = await deepseek.query({ id: 'ds', type: 'deepseek', apiKey: 'k' }, { request })
  assert.equal(result.mode, 'metered')
  assert.equal(result.balance.amount, 42.1)
  assert.equal(result.balance.granted, 10)
  assert.equal(result.balance.currency, 'CNY')
})

test('deepseek：没有凭证时直接失败，不发请求', async () => {
  const result = await deepseek.query({ id: 'ds', type: 'deepseek', apiKeyEnv: 'NOT_SET_KEY_X' }, { request: route({}) })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'missing-key')
})

test('litellm：/key/info 可用时走管理路由', async () => {
  const request = route({ 'https://gw.example.com/key/info': { json: litellmKeyInfo } })
  const result = await litellm.query(
    { id: 'gw', type: 'litellm', baseURL: 'https://gw.example.com', apiKey: 'k', currency: 'USD' },
    { request },
  )
  assert.equal(result.ok, true)
  assert.equal(result.mode, 'metered')
  assert.equal(result.balance.amount, 12.5)
  assert.equal(result.balance.limit, 200)
  assert.equal(result.balance.remaining, 187.5)
  assert.equal(result.meta.route, 'key/info')
})

test('litellm：/key/info 403 时退化到 chat 响应头', async () => {
  const request = route({
    'https://gw.example.com/key/info': { status: 403, ok: false, text: '{"detail":"Virtual key is not allowed"}' },
    'https://gw.example.com/v1/models': { json: { data: [{ id: 'kimi-k2' }] } },
    'POST https://gw.example.com/v1/chat/completions': {
      json: { choices: [] },
      headers: {
        'x-litellm-key-spend': '2.93',
        'x-litellm-key-max-budget': '999999',
        'x-litellm-response-cost': '0.00002',
      },
    },
  })
  const result = await litellm.query(
    { id: 'gw', type: 'litellm', baseURL: 'https://gw.example.com', apiKey: 'k' },
    { request },
  )
  assert.equal(result.ok, true)
  assert.equal(result.meta.route, 'chat-headers')
  assert.equal(result.balance.limit, 999999)
  assert.ok(result.balance.remaining > 999990)
  assert.ok(result.warnings.some((warning) => warning.includes('403')))
})

test('litellm：模型都不放行时区分得出来', async () => {
  const rejected = { status: 403, ok: false, text: '{"error":{"message":"model_not_allowed"}}' }
  const request = route({
    'https://gw.example.com/key/info': { status: 403, ok: false, text: '{"detail":"not allowed"}' },
    'https://gw.example.com/v1/models': { json: { data: [{ id: 'claude-opus-4-5' }] } },
    'POST https://gw.example.com/v1/chat/completions': rejected,
  })
  const result = await litellm.query(
    { id: 'gw', type: 'litellm', baseURL: 'https://gw.example.com', apiKey: 'k', models: ['kimi-k2'] },
    { request },
  )
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'probe-failed')
  assert.ok(result.warnings.some((warning) => warning.includes('不被该 key 放行')))
})

test('litellm：probe=false 时不发 chat 请求', async () => {
  const request = route({
    'https://gw.example.com/key/info': { status: 403, ok: false, text: '{}' },
  })
  const result = await litellm.query(
    { id: 'gw', type: 'litellm', baseURL: 'https://gw.example.com', apiKey: 'k', probe: false },
    { request },
  )
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'forbidden')
})

test('litellm：网关按 USD 记账时，用 rate 折成人民币展示并保留原值', async () => {
  const balance = litellm.buildBudget({ spend: 2.97, maxBudget: 999999, currency: 'CNY', rate: 7.2 })
  assert.equal(balance.currency, 'CNY')
  assert.ok(Math.abs(balance.amount - 21.384) < 1e-9, `实际 ${balance.amount}`)
  assert.equal(balance.rate, 7.2)
  assert.equal(balance.native.currency, 'USD')
  assert.equal(balance.native.amount, 2.97)
  assert.equal(balance.unlimited, true)
})

test('litellm：不换算时保持 USD，且不塞 native', () => {
  const balance = litellm.buildBudget({ spend: 2.97, maxBudget: 200 })
  assert.equal(balance.currency, 'USD')
  assert.equal(balance.amount, 2.97)
  assert.equal(balance.native, undefined)
})

test('litellm：currency=CNY 会透传到查询结果', async () => {
  const request = route({
    'https://gw.example.com/key/info': { status: 403, ok: false, text: '{}' },
    'https://gw.example.com/v1/models': { json: { data: [{ id: 'kimi-k2' }] } },
    'POST https://gw.example.com/v1/chat/completions': {
      json: { choices: [] },
      headers: { 'x-litellm-key-spend': '2.97', 'x-litellm-key-max-budget': '999999' },
    },
  })
  const result = await litellm.query(
    { id: 'gw', type: 'litellm', baseURL: 'https://gw.example.com', apiKey: 'k', currency: 'CNY', rate: 7.2 },
    { request },
  )
  assert.equal(result.balance.currency, 'CNY')
  assert.ok(Math.abs(result.balance.amount - 21.384) < 1e-9)
  assert.equal(result.balance.native.amount, 2.97)
})

test('litellm：日额度走台账增量，月额度在 spendScope=month 时直接用累计值', () => {
  const now = new Date(2026, 10, 4, 12, 0, 0).getTime()
  const dayStart = new Date(2026, 10, 4, 0, 0, 0).getTime()
  const samples = [
    { t: dayStart, spend: 10 },
    { t: now, spend: 12.3 },
  ]
  const { windows, warnings } = litellm.limitWindows(
    { id: 'gw', currency: 'CNY', rate: 1, limits: { daily: 20, monthly: 150 }, spendScope: 'month' },
    12.3,
    { now, samples },
  )
  assert.equal(windows.length, 2)
  assert.equal(windows[0].label, '日额度')
  assert.ok(Math.abs(windows[0].used - 2.3) < 1e-9)
  assert.equal(windows[0].summary, '¥2.30 / ¥20.00')
  assert.equal(windows[1].label, '月额度')
  // 累计值当月 = 本月已用，不需要估算，也不会误报「不完整」。
  assert.equal(windows[1].used, 12.3)
  assert.ok(Math.abs(windows[1].percent - 8.2) < 1e-9)
  assert.equal(warnings.length, 0)
})

test('litellm：没配 spendScope 时月额度靠台账，基线不全就显示 —', () => {
  const now = new Date(2026, 10, 4, 12, 0, 0).getTime()
  const { windows, warnings } = litellm.limitWindows(
    { id: 'gw', currency: 'CNY', limits: { monthly: 150 } },
    12.3,
    { now, samples: [{ t: now - 3600_000, spend: 12 }] },
  )
  assert.equal(windows[0].summary, '— / ¥150.00')
  assert.match(warnings[0], /月额度统计不完整/)
})

test('litellm：没配 limits 就不出额度窗口', () => {
  const { windows } = litellm.limitWindows({ id: 'gw' }, 3, { samples: [] })
  assert.deepEqual(windows, [])
})

test('litellm：日额度没有基线时显示 — 而不是 0%', () => {
  const now = new Date(2026, 10, 4, 12, 0, 0).getTime()
  const later = new Date(2026, 10, 4, 12, 30, 0).getTime()
  const { windows, warnings } = litellm.limitWindows(
    { id: 'gw', currency: 'CNY', limits: { daily: 20 } },
    12.3,
    { now, samples: [{ t: later, spend: 12.3 }] },
  )
  assert.equal(windows.length, 1)
  assert.equal(windows[0].percent, undefined)
  assert.equal(windows[0].summary, '— / ¥20.00')
  assert.ok(warnings.some((warning) => warning.includes('日额度没有接口口径')))
})

// ---- carryOver 与 spendScope=day（业务日口径） ----

const MONTH_START = startOfMonth(NOON)

test('litellm：carryOver 只对指定月份生效，计入月额度', () => {
  const samples = [
    { t: MONTH_START, spend: 12 },
    { t: NOON, spend: 12.3 },
  ]
  const { windows, warnings } = litellm.limitWindows(
    { id: 'gw', currency: 'CNY', limits: { monthly: 150 }, carryOver: { month: '2026-11', amount: 20 } },
    12.3,
    { now: NOON, samples },
  )
  assert.equal(windows.length, 1)
  assert.ok(Math.abs(windows[0].used - 20.3) < 1e-9, `实测 0.3 + carryOver 20 = 20.3，实际 ${windows[0].used}`)
  assert.equal(windows[0].summary, '¥20.30 / ¥150.00')
  assert.ok(warnings.some((warning) => warning.includes('补录')))
})

test('litellm：carryOver 跨月自动失效，不产生补录警告', () => {
  const samples = [
    { t: MONTH_START, spend: 12 },
    { t: NOON, spend: 12.3 },
  ]
  const { windows, warnings } = litellm.limitWindows(
    { id: 'gw', currency: 'CNY', limits: { monthly: 150 }, carryOver: { month: '2026-10', amount: 20 } },
    12.3,
    { now: NOON, samples },
  )
  assert.ok(Math.abs(windows[0].used - 0.3) < 1e-9)
  assert.equal(warnings.some((warning) => warning.includes('补录')), false)
})

test('litellm：基线不完整但有 carryOver 时，用 carryOver + 残缺增量兜底', () => {
  // 首次采样比月初晚 1 小时 → truncated；没有 carryOver 时显示 —，有则补上。
  const samples = [{ t: MONTH_START + 3600_000, spend: 12 }]
  const bare = litellm.limitWindows(
    { id: 'gw', currency: 'CNY', limits: { monthly: 150 } },
    12,
    { now: NOON, samples },
  )
  assert.equal(bare.windows[0].used, undefined)
  assert.equal(bare.windows[0].summary, '— / ¥150.00')

  const patched = litellm.limitWindows(
    { id: 'gw', currency: 'CNY', limits: { monthly: 150 }, carryOver: { month: '2026-11', amount: 30 } },
    12,
    { now: NOON, samples },
  )
  assert.ok(Math.abs(patched.windows[0].used - 30) < 1e-9)
})

test('litellm：carryOverFor 与 measuredMonthly 直接可用', () => {
  assert.equal(litellm.carryOverFor({ carryOver: { month: '2026-11', amount: 5 } }, NOON), 5)
  assert.equal(litellm.carryOverFor({ carryOver: { month: '2026-12', amount: 5 } }, NOON), 0)
  assert.equal(litellm.carryOverFor({ carryOver: null }, NOON), 0)
  assert.equal(litellm.carryOverFor({}, NOON), 0)

  const samples = [
    { t: MONTH_START, spend: 12 },
    { t: NOON, spend: 12.3 },
  ]
  const lifetime = litellm.measuredMonthly({ id: 'gw' }, samples, { now: NOON })
  assert.ok(Math.abs(lifetime.used - 0.3) < 1e-9)
  assert.equal(lifetime.truncated, false)

  const monthly = litellm.measuredMonthly({ id: 'gw', spendScope: 'month' }, samples, { now: NOON })
  assert.equal(monthly.used, 12.3, '计数器按月重置：本月最后一次读数就是实测值')

  const daily = litellm.measuredMonthly(
    { id: 'gw', spendScope: 'day', dayStartHour: 8 },
    samples,
    { now: NOON },
  )
  // 11-01 00:00 的样本归属 10-31 的业务日，11 月只剩 11-04 一个业务日 → 12.3。
  assert.ok(Math.abs(daily.used - 12.3) < 1e-9)
  assert.equal(daily.truncated, false)

  const empty = litellm.measuredMonthly({ id: 'gw', spendScope: 'day' }, [], { now: NOON })
  assert.equal(empty.used, undefined, '没有任何采样时实测值是「未知」，不是 0')
  assert.equal(empty.truncated, true)
})

test('litellm：spendScope=day 日额度用计数本身，月额度按业务日求和', () => {
  const d3 = new Date(2026, 10, 3, 10, 0).getTime()
  const d3Later = new Date(2026, 10, 3, 18, 0).getTime()
  const d4 = new Date(2026, 10, 4, 9, 0).getTime()
  const samples = [
    { t: d3, spend: 5 },
    { t: d3Later, spend: 7 },
    { t: d4, spend: 3 },
  ]
  const { windows, warnings } = litellm.limitWindows(
    { id: 'gw', currency: 'CNY', limits: { daily: 20, monthly: 150 }, spendScope: 'day', dayStartHour: 8 },
    3,
    { now: NOON, samples },
  )
  assert.equal(windows.length, 2)
  // 日额度 = 累计计数本身（网关每天重置），重置点是下一个业务日 08:00。
  assert.equal(windows[0].label, '日额度')
  assert.equal(windows[0].used, 3)
  assert.equal(new Date(windows[0].resetAt).getDate(), 5)
  assert.equal(new Date(windows[0].resetAt).getHours(), 8)
  // 月额度 = 11-03 最大值 7 + 11-04 的 3 = 10。
  assert.ok(Math.abs(windows[1].used - 10) < 1e-9)
  assert.equal(warnings.length, 0)
})

test('litellm：spendScope=day 没有采样基线时月额度显示 —', () => {
  const { windows, warnings } = litellm.limitWindows(
    { id: 'gw', currency: 'CNY', limits: { daily: 20, monthly: 150 }, spendScope: 'day' },
    3,
    { now: NOON, samples: [] },
  )
  assert.equal(windows[0].used, 3, '日额度仍来自计数本身')
  assert.equal(windows[1].used, undefined)
  assert.equal(windows[1].summary, '— / ¥150.00')
  assert.ok(warnings.some((warning) => warning.includes('月额度统计不完整')))
})
