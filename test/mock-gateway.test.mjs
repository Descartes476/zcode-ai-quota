// mock 网关回归测试：验收发现的四类问题全部在这里防复发。
//  - 403 → chat 探测 → x-litellm-key-spend 解析（adapter 层 + 引擎层）
//  - spendScope=day + dayStartHour=8：日额度 = 计数本身，重置 = 明天 08:00
//  - 月额度 = 本月各业务日最后一次计数之和（同日回退取最大；08:00 前归属前一业务日）
//  - carryOver 只在 month 匹配的窗口生效（11 月配 22.8，12 月查询不计入）
//  - rate=1 + currency=CNY：¥ 显示、无 (US$ × 1) 换算标注
//  - 修正流：目标 30 → carryOver = 30 − 台账实测 → 再查月额度 = 30
//  - report / refresh_one / snapshot 三条路径输出一致；两条刷新路径解析同一把 key
//  - 配置指纹：改 rate/换 key 后快照过期（不再展示旧口径窗口），刷新后恢复一致
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as litellm from '../adapters/litellm.js'
import { createEngine } from '../lib/engine.js'
import { accountFingerprint, isSnapshotFresh } from '../lib/fingerprint.js'
import { resolveApiKey } from '../lib/keys.js'
import { nextBusinessDayStart, nextMonthStart } from '../lib/ledger.js'
import { readLocalOverrides } from '../lib/overrides.js'
import { renderReport } from '../lib/render.js'

const here = dirname(fileURLToPath(import.meta.url))

async function startMock() {
  const port = 20000 + Math.floor(Math.random() * 20000)
  const child = spawn(
    process.execPath,
    // 剥离测试运行器环境标记：mock 脚本靠它区分「被扫描」和「被测试 spawn」
    [join(here, 'mock-gateway.mjs'), String(port)],
    {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    },
  )
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('mock 网关启动超时')), 10000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (chunk.includes(`mock litellm :${port}`)) {
        clearTimeout(timer)
        resolve()
      }
    })
  })
  return { port, child }
}

const mock = await startMock()
test.after(() => mock.child.kill())

/** 真实口径的网关账户：人民币记账 rate=1、每天 08:00 重置、月 150/日 20。 */
function mockAccount(extra = {}) {
  return {
    id: 'gw',
    type: 'litellm',
    label: '公司AI网关',
    baseURL: `http://127.0.0.1:${mock.port}`,
    apiKey: 'mock-key',
    currency: 'CNY',
    rate: 1,
    limits: { daily: 20, monthly: 150 },
    spendScope: 'day',
    dayStartHour: 8,
    ...extra,
  }
}

function tempPaths() {
  const dir = mkdtempSync(join(tmpdir(), 'zcode-aq-mock-'))
  return {
    snapshotPath: join(dir, 'last.json'),
    overridesPath: join(dir, 'overrides.json'),
    statePath: join(dir, 'state.json'),
  }
}

/** 固定「白天」时刻做窗口断言，避免测试在 00:00–08:00 运行时业务日归前一天导致漂移。 */
function noonOn(year, month0, day) {
  return new Date(year, month0, day, 12, 0, 0).getTime()
}

// ---------------------------------------------------------------- 修复3 + 探测路径
test('mock：403 → chat 探测 → spend 从响应头解析；rate=1 无 US$ 标注；日额度=计数、重置=明天 08:00', async () => {
  const result = await litellm.query(mockAccount(), { timeoutMs: 15000 })
  assert.equal(result.ok, true, `查询失败：${result.error?.message}`)
  assert.equal(result.meta.route, 'chat-headers', '/key/info 403 后应走 chat 探测')
  assert.ok(Math.abs(result.balance.amount - 3.280002) < 1e-6, `spend 实际 ${result.balance.amount}`)
  // rate=1：不附 native 换算（否则渲染会出「(US$3.28 × 1)」这种尾巴）。
  assert.equal(result.balance.native, undefined)
  // 日额度 = 计数本身；重置点是下一个业务日 08:00。
  const daily = result.windows.find((w) => w.label === '日额度')
  assert.ok(Math.abs(daily.used - 3.280002) < 1e-6)
  assert.equal(daily.resetAt, nextBusinessDayStart(Date.now(), 8))
  assert.equal(new Date(daily.resetAt).getHours(), 8)
  assert.match(daily.summary, /^¥3\.28 \/ ¥20\.00$/)
  assert.equal(daily.summary.includes('US$'), false)
  const text = renderReport([result])
  assert.equal(text.includes('US$'), false, 'report 文本不应出现美元换算标注')
})

// ---------------------------------------------------------------- 月额度业务日求和 + summary
test('月额度 = 本月各业务日最后计数之和：同日回退取最大，08:00 前归属前一业务日；summary 纯 ¥', () => {
  const now = noonOn(2026, 11, 2) // 2026-12-02 12:00
  const samples = [
    { t: new Date(2026, 11, 1, 10, 0).getTime(), spend: 5 },
    { t: new Date(2026, 11, 1, 15, 0).getTime(), spend: 7 },
    { t: new Date(2026, 11, 1, 16, 0).getTime(), spend: 2 }, // 计数回退：当天取最大 7
    { t: new Date(2026, 11, 2, 7, 0).getTime(), spend: 8 }, // 08:00 前 → 仍属业务日 12-01 → max=8
    { t: new Date(2026, 11, 2, 9, 0).getTime(), spend: 3 },
  ]
  const { windows, warnings } = litellm.limitWindows(mockAccount({ carryOver: undefined }), 3, { now, samples })
  assert.deepEqual(warnings, [])
  const monthly = windows.find((w) => w.label === '月额度')
  assert.ok(Math.abs(monthly.used - 11) < 1e-9, `8（12-01）+ 3（12-02）= 11，实际 ${monthly.used}`)
  assert.match(monthly.summary, /^¥11\.00 \/ ¥150\.00$/)
  assert.equal(monthly.summary.includes('US$'), false)
  assert.equal(monthly.resetAt, new Date(2027, 0, 1).getTime(), '12 月窗口重置 = 2027-01-01 00:00')
  const daily = windows.find((w) => w.label === '日额度')
  assert.equal(daily.used, 3, '日额度 = 计数本身')
  assert.equal(daily.resetAt, nextBusinessDayStart(now, 8))
  assert.equal(new Date(daily.resetAt).getDate(), 3)
  assert.equal(new Date(daily.resetAt).getHours(), 8)
})

// ---------------------------------------------------------------- carryOver 跨月失效
test('carryOver 只对 month 匹配的窗口生效：11 月配 22.8，12 月查询不计入；12 月重置 = 01-01', () => {
  const carry = { month: '2026-11', amount: 22.8 }
  const novNow = noonOn(2026, 10, 20)
  const decNow = noonOn(2026, 11, 2)
  const novSamples = [
    { t: new Date(2026, 10, 20, 9, 0).getTime(), spend: 5 },
    { t: novNow, spend: 7 },
  ]
  const decSamples = [
    { t: new Date(2026, 11, 1, 9, 0).getTime(), spend: 5 },
    { t: decNow, spend: 7 },
  ]
  const inNovember = litellm.limitWindows(mockAccount({ carryOver: carry }), 7, { now: novNow, samples: novSamples })
  const november = inNovember.windows.find((w) => w.label === '月额度')
  assert.ok(Math.abs(november.used - 29.8) < 1e-9, `11 月：实测 7 + 22.8 = 29.8，实际 ${november.used}`)

  const inDecember = litellm.limitWindows(mockAccount({ carryOver: carry }), 7, { now: decNow, samples: decSamples })
  const december = inDecember.windows.find((w) => w.label === '月额度')
  assert.ok(Math.abs(december.used - 12) < 1e-9, `12 月 carryOver 过期：实测两天求和 5+7=12（无 22.8），实际 ${december.used}`)
  assert.equal(december.resetAt, new Date(2027, 0, 1).getTime(), '12 月窗口重置 = 2027-01-01 00:00')
})

// ---------------------------------------------------------------- 双路径一致
test('report 与 refresh_one 与 snapshot 三条路径的窗口/重置/summary 完全一致', async () => {
  const paths = tempPaths()
  const engine = createEngine({
    autoDiscover: false,
    accounts: [mockAccount()],
    snapshotPath: paths.snapshotPath,
    overridesPath: paths.overridesPath,
    statePath: paths.statePath,
    timeoutMs: 15000,
  })
  const normalize = (windows) =>
    JSON.stringify(
      (windows ?? []).map((w) => ({
        label: w.label,
        used: Math.round((w.used ?? -1) * 100) / 100,
        percent: w.percent === undefined ? null : Math.round(w.percent * 100) / 100,
        summary: w.summary,
        resetAt: w.resetAt,
      })),
    )
  const report = await engine.report({ refresh: true, terms: ['gw'] })
  assert.equal(report.ok, true, report.text)
  assert.ok(Array.isArray(report.results), 'report 要带 results 给测试比对')
  const reportWindows = normalize(report.results[0].windows)

  const refreshed = await engine.refreshOne('gw')
  assert.equal(normalize(refreshed.windows), reportWindows, '单卡刷新与直查必须完全一致')

  // snapshot 读回（面板数据源）：同一账户、同一窗口。
  const snap = engine.snapshot()
  const snapAccount = snap.accounts.find((a) => a.id === 'gw')
  assert.ok(snapAccount !== undefined, '单卡刷新后快照必须落盘（面板才读得到）')
  assert.equal(normalize(snapAccount.windows), reportWindows, '快照路径与直查也要一致')
})

// ---------------------------------------------------------------- key 解析一致性
test('双路径解析同一把 key：配置了 apiKeyEnv 时用环境变量那把（不再各查各的）', async () => {
  // 记录每条请求的 Authorization 头，对比 report 与 refresh_one 是否用同一把 key。
  const seen = []
  const server = createServer((req, res) => {
    seen.push(req.headers.authorization)
    res.setHeader('content-type', 'application/json')
    if (req.url === '/key/info') {
      res.writeHead(403)
      res.end('{"error":{"message":"Virtual key is not allowed"}}')
    } else if (req.url === '/v1/models') {
      res.end('{"data":[{"id":"glm-5.3-flash"}]}')
    } else {
      res.end('{"choices":[]}')
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  process.env.ZCODE_MOCK_GW_KEY = 'env-key-123'
  const paths = tempPaths()
  const account = {
    ...mockAccount({ baseURL: `http://127.0.0.1:${port}` }),
    apiKey: undefined,
    apiKeyEnv: 'ZCODE_MOCK_GW_KEY',
  }
  const engine = createEngine({
    autoDiscover: false,
    accounts: [account],
    snapshotPath: paths.snapshotPath,
    overridesPath: paths.overridesPath,
    statePath: paths.statePath,
    timeoutMs: 15000,
  })
  await engine.report({ refresh: true, terms: ['gw'] })
  await engine.refreshOne('gw')
  server.close()

  assert.ok(seen.length >= 2, `至少两次请求（key/info + 探测），实际 ${seen.length}`)
  for (const auth of seen) {
    assert.equal(auth, 'Bearer env-key-123', '所有请求都用环境变量那把 key')
  }
})

test('resolveApiKey 优先级：config > 环境变量 > refs', () => {
  process.env.ZCODE_KEY_ORDER_TEST = 'env-key'
  const refs = { ZCODE_KEY_ORDER_TEST: 'refs-key' }
  // 三层都在 → config 赢
  assert.deepEqual(resolveApiKey({ apiKey: 'config-key', apiKeyEnv: 'ZCODE_KEY_ORDER_TEST' }, { refs }), {
    key: 'config-key',
    source: 'config',
  })
  // 没有 config → env 赢（哪怕 refs 里同名）
  assert.deepEqual(resolveApiKey({ apiKeyEnv: 'ZCODE_KEY_ORDER_TEST' }, { refs }), {
    key: 'env-key',
    source: 'env',
    envName: 'ZCODE_KEY_ORDER_TEST',
  })
  // 只有 refs → refs
  const savedEnv = process.env.ZCODE_KEY_ORDER_TEST
  delete process.env.ZCODE_KEY_ORDER_TEST
  assert.deepEqual(resolveApiKey({ apiKeyEnv: 'ZCODE_KEY_ORDER_TEST' }, { refs }), {
    key: 'refs-key',
    source: 'credentials',
    envName: 'ZCODE_KEY_ORDER_TEST',
  })
  process.env.ZCODE_KEY_ORDER_TEST = savedEnv
})

// ---------------------------------------------------------------- 修正流（engine + mock）
test('修正流：carryOver = 目标 − 台账实测 → 再查月额度 = 目标；覆盖项写回', async () => {
  const paths = tempPaths()
  const engine = createEngine({
    autoDiscover: false,
    accounts: [mockAccount()],
    snapshotPath: paths.snapshotPath,
    overridesPath: paths.overridesPath,
    statePath: paths.statePath,
    timeoutMs: 15000,
  })
  await engine.refreshOne('gw')

  const correction = await engine.correct('gw', 30)
  assert.ok(
    Math.abs(correction.carryOver - (30 - correction.measuredUsed)) < 1e-6,
    `carryOver = 30 − 台账实测(${correction.measuredUsed})，实际 ${correction.carryOver}`,
  )

  const overrides = readLocalOverrides({ path: paths.overridesPath })
  assert.equal(overrides.gw.carryOver.month, correction.month)
  assert.ok(Math.abs(overrides.gw.carryOver.amount - correction.carryOver) < 1e-6)

  const again = await engine.refreshOne('gw')
  const monthly = again.windows.find((w) => w.label === '月额度')
  assert.ok(Math.abs(monthly.used - 30) < 1e-4, `修正后再查月额度应≈30，实际 ${monthly.used}`)
  assert.equal(monthly.summary.split('/')[0].trim(), '¥30.00')

  // 面板快照读到的月额度同样 = 30。
  const snap = engine.snapshot()
  const snapMonthly = snap.accounts.find((a) => a.id === 'gw').windows.find((w) => w.label === '月额度')
  assert.ok(Math.abs(snapMonthly.used - 30) < 1e-4)
})

// ---------------------------------------------------------------- 快照过期判定（修复1）
test('配置指纹：改 rate 后快照过期（不展示旧口径窗口），刷新后恢复一致；rate≠1 保留 native', async () => {
  const paths = tempPaths()
  const engine = createEngine({
    autoDiscover: false,
    accounts: [mockAccount()],
    snapshotPath: paths.snapshotPath,
    overridesPath: paths.overridesPath,
    statePath: paths.statePath,
    timeoutMs: 15000,
  })
  await engine.refreshAll()
  const before = engine.snapshot().accounts.find((a) => a.id === 'gw')
  assert.equal(before.ok, true)
  assert.ok(before.windows.length > 0)

  // 改本机覆盖项（等价于用户改 rate 口径）：指纹变化 → 快照过期。
  const { writeOverrides } = await import('../lib/overrides.js')
  writeOverrides({ gw: { rate: 7.2 } }, { path: paths.overridesPath })
  const after = engine.snapshot().accounts.find((a) => a.id === 'gw')
  assert.equal(after.ok, false, '配置变更后旧窗口不能再当真数据展示')
  assert.equal(after.error.code, 'config-changed')
  assert.equal(after.windows.length, 0, '旧口径窗口必须清空')

  // 刷新一次 → 新口径立刻生效，且与直查一致。
  const refreshed = await engine.refreshOne('gw')
  assert.ok(Math.abs(refreshed.balance.amount - 3.28 * 7.2) < 0.01, 'rate=7.2 后金额折算为人民币')
  assert.notEqual(refreshed.balance.native, undefined, 'rate≠1 时保留 native 原值')
  const snap2 = engine.snapshot().accounts.find((a) => a.id === 'gw')
  assert.equal(snap2.ok, true)
  assert.equal(JSON.stringify(snap2.windows), JSON.stringify(refreshed.windows))
})

// ---------------------------------------------------------------- 指纹工具本身
test('旧版快照（无 configHash 字段）视为过期：升级后强制刷新一次', () => {
  const account = mockAccount()
  const stale = { id: 'gw', ok: true, windows: [{ label: '月额度', used: 23.62 }] } // 无 configHash
  assert.equal(isSnapshotFresh(stale, account), false)
  assert.equal(isSnapshotFresh({ ...stale, configHash: accountFingerprint(account) }, account), true)
})
