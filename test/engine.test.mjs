// 查询引擎：账户解析 / 快照 / 单卡刷新 / 全量刷新 / 月额度修正 / 定时抓取配置
// 用注入路径 + stub fetch，不联网、不碰真实数据目录。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createEngine, parseInput, matchesAccount, normalizeConfig } from '../lib/engine.js'
import { readOverrides, readLocalOverrides } from '../lib/overrides.js'
import { readSnapshot } from '../lib/snapshot.js'
import { startOfMonth } from '../lib/ledger.js'

const deepseekBalance = readFileSync(new URL('./fixtures/deepseek-balance.json', import.meta.url), 'utf8')

function tempPaths() {
  const dir = mkdtempSync(join(tmpdir(), 'zcode-aq-engine-'))
  return {
    snapshotPath: join(dir, 'last.json'),
    overridesPath: join(dir, 'overrides.json'),
    statePath: join(dir, 'state.json'),
  }
}

/** 注入引擎的假 request（fetch 形状）：不联网，deepseek 适配器读到固定余额 fixture。 */
function stubRequest() {
  let calls = 0
  const request = async () => {
    calls += 1
    return {
      ok: true,
      status: 200,
      headers: { 'content-type': 'application/json' },
      text: deepseekBalance,
      json: JSON.parse(deepseekBalance),
      latencyMs: 1,
    }
  }
  request.count = () => calls
  request.reset = () => { calls = 0 }
  return request
}

function makeEngine({ accounts = [{ id: 'deepseek', type: 'deepseek', label: 'DeepSeek 官方', apiKey: 'test-key' }] } = {}) {
  const paths = tempPaths()
  const request = stubRequest()
  const engine = createEngine({
    autoDiscover: false,
    cacheTtlMs: 60000,
    accounts,
    snapshotPath: paths.snapshotPath,
    overridesPath: paths.overridesPath,
    statePath: paths.statePath,
  }, { request })
  return { engine, paths, fetchCalls: request }
}

test('snapshot：只读上次快照 + known 清单（带 manualOnly 标记），不发外部请求', async () => {
  const { engine, fetchCalls } = makeEngine({
    accounts: [
      { id: 'deepseek', type: 'deepseek', apiKey: 'k' },
      { id: 'gw', type: 'litellm', manualOnly: true },
    ],
  })
  const snap = engine.snapshot()
  assert.equal(fetchCalls.count(), 0, 'snapshot 不能打外部请求')
  assert.equal(snap.ok, true)
  assert.equal(snap.generatedAt, null)
  assert.equal(snap.accounts.length, 0)
  assert.deepEqual(snap.known.map((account) => ({ id: account.id, manualOnly: account.manualOnly })), [
    { id: 'deepseek', manualOnly: false },
    { id: 'gw', manualOnly: true },
  ])
})

test('refreshAll：全部重查并覆盖快照', async () => {
  const { engine, paths, fetchCalls } = makeEngine()
  const payload = await engine.refreshAll()
  assert.equal(payload.okCount, 1)
  assert.equal(payload.accounts[0].id, 'deepseek')
  assert.equal(fetchCalls.count(), 1)
  const saved = readSnapshot({ path: paths.snapshotPath })
  assert.equal(saved.accounts.length, 1)
})

test('refreshOne：只查一家并并回快照', async () => {
  const { engine, paths, fetchCalls } = makeEngine({
    accounts: [
      { id: 'deepseek', type: 'deepseek', apiKey: 'k' },
      { id: 'glm', type: 'deepseek', apiKey: 'k2' },
    ],
  })
  await engine.refreshAll()
  fetchCalls.reset()
  const account = await engine.refreshOne('glm')
  assert.equal(account.id, 'glm')
  assert.equal(fetchCalls.count(), 1, '单卡刷新只查这一家')
  const saved = readSnapshot({ path: paths.snapshotPath })
  assert.equal(saved.accounts.length, 2, '另一张卡不受影响')
  assert.equal(saved.okCount, 2)
  await assert.rejects(() => engine.refreshOne('nope'), (error) => error.code === 'not-found')
})

test('correct：carryOver 写进覆盖项、快照月额度立即生效', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zcode-aq-correct-'))
  const snapshotPath = join(dir, 'last.json')
  const overridesPath = join(dir, 'overrides.json')
  const statePath = join(dir, 'state.json')
  const now = Date.now()
  const monthStart = startOfMonth(now)
  // 种快照（月额度窗口）与台账
  writeFileSync(snapshotPath, JSON.stringify({
    ok: true, generatedAt: now, okCount: 1,
    accounts: [{
      id: 'gw', label: '公司AI网关', type: 'litellm', ok: true, mode: 'metered', confidence: 0.92,
      balance: null,
      windows: [{ label: '月额度', used: 23.5, limit: 150, percent: 15.7, unitLabel: '', summary: '¥23.50 / ¥150.00' }],
      plan: null, credits: [], warnings: [], error: null,
    }],
  }), 'utf8')
  writeFileSync(statePath, JSON.stringify({
    accounts: { gw: { samples: [{ t: monthStart, spend: 10 }, { t: monthStart + 3600_000, spend: 23.5 }] } },
  }), 'utf8')

  // 修正流不发起网络请求（只读台账 + 写覆盖项 + 改快照），无需注入 request。
  const engine = createEngine({
    autoDiscover: false,
    accounts: [{ id: 'gw', type: 'litellm', label: '公司AI网关', apiKey: 'k', currency: 'CNY', limits: { monthly: 150 } }],
    snapshotPath,
    overridesPath,
    statePath,
  })
  const result = await engine.correct('gw', 100)
  assert.ok(Math.abs(result.carryOver - 86.5) < 1e-6, `carryOver = 100 − 13.5，实际 ${result.carryOver}`)
  assert.equal(result.month, monthKeyOf(now))
  assert.equal(result.account.windows[0].used, 100)
  assert.equal(result.account.windows[0].summary, '¥100.00 / ¥150.00')
  // 覆盖项已写（本机层），合并视角能看到
  const local = readLocalOverrides({ path: overridesPath })
  assert.ok(Math.abs(local.gw.carryOver.amount - 86.5) < 1e-6)
  const merged = readOverrides({ legacy: {}, local })
  assert.equal(merged.gw.carryOver.month, monthKeyOf(now))
  assert.ok(Math.abs(merged.gw.carryOver.amount - 86.5) < 1e-6)
  // 快照落盘
  const saved = JSON.parse(readFileSync(snapshotPath, 'utf8'))
  assert.equal(saved.accounts[0].windows[0].used, 100)
  // 非法金额 400 语义
  await assert.rejects(() => engine.correct('gw', -5), /正数/)
  await assert.rejects(() => engine.correct('nope', 10), (error) => error.code === 'not-found')
})

test('report：terms 过滤与无匹配', async () => {
  const { engine } = makeEngine({
    accounts: [
      { id: 'deepseek', type: 'deepseek', apiKey: 'k' },
      { id: 'glm', type: 'deepseek', apiKey: 'k2' },
    ],
  })
  const all = await engine.report({})
  assert.match(all.text, /2\/2 个 provider 可用/)
  const filtered = await engine.report({ terms: ['glm'] })
  assert.match(filtered.text, /GLM|glm/)
  assert.ok(!filtered.text.includes('DeepSeek 官方'))
  const none = await engine.report({ terms: ['不存在'] })
  assert.match(none.text, /没有匹配/)
})

test('parseInput 与 matchesAccount', () => {
  assert.deepEqual(parseInput('网关 refresh'), { terms: ['网关'], refresh: true })
  assert.deepEqual(parseInput(''), { terms: [], refresh: false })
  assert.equal(matchesAccount({ id: 'gw', type: 'litellm', label: '公司AI网关' }, ['网关']), true)
  assert.equal(matchesAccount({ id: 'gw', type: 'litellm' }, ['deepseek']), false)
  assert.equal(matchesAccount({ id: 'a' }, []), true)
})

test('normalizeConfig：钳制与路径透传', () => {
  const config = normalizeConfig({ cacheTtlMs: 1, timeoutMs: 'bad', accounts: [{ type: 'deepseek' }, null, 'x'] })
  assert.equal(config.cacheTtlMs, 1000, '下限 1000')
  assert.equal(config.timeoutMs, 15000)
  assert.equal(config.accounts.length, 1)
  assert.equal(config.autoDiscover, true)
})

test('startCaptures：captureAt 非法的账户不排定时器，也不抛错', async () => {
  const { engine } = makeEngine({ accounts: [{ id: 'x', type: 'deepseek', apiKey: 'k', captureAt: 'bad-time' }] })
  engine.startCaptures() // 不应抛
  await engine.report({ terms: ['x'] })
})

function monthKeyOf(timestamp) {
  const date = new Date(timestamp)
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}`
}
