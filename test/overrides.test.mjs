// 覆盖项：DSH 只读作底 + 本机 overrides.json 优先；writeOverrides 只写 ZCode 文件
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  applyOverrides,
  readLegacyOverrides,
  readLocalOverrides,
  readOverrides,
  writeOverrides,
} from '../lib/overrides.js'

function tempFile(content, name = 'overrides.json') {
  const dir = mkdtempSync(join(tmpdir(), 'zcode-aq-'))
  const file = join(dir, name)
  if (content !== undefined) writeFileSync(file, content, 'utf8')
  return file
}

test('readOverrides：legacy 作底、本机按账户深合并（zcode 优先）', () => {
  const legacyFile = tempFile(JSON.stringify({
    accounts: {
      '公司ai网关': { currency: 'CNY', rate: 7.2, limits: { daily: 20, monthly: 150 } },
      glm: { label: 'GLM 旧名' },
    },
  }))
  const localFile = tempFile(JSON.stringify({
    accounts: {
      '公司ai网关': { rate: 7.4, carryOver: { month: '2026-11', amount: 87.5 } },
    },
  }), 'overrides.json')

  const merged = readOverrides({
    legacy: readLegacyOverrides({ path: legacyFile }),
    local: readLocalOverrides({ path: localFile }),
  })
  assert.equal(merged['公司ai网关'].currency, 'CNY', 'legacy 的 currency 保留')
  assert.equal(merged['公司ai网关'].rate, 7.4, '本机 rate 覆盖 legacy')
  assert.deepEqual(merged['公司ai网关'].limits, { daily: 20, monthly: 150 })
  assert.deepEqual(merged['公司ai网关'].carryOver, { month: '2026-11', amount: 87.5 })
  assert.equal(merged.glm.label, 'GLM 旧名', '本机没提到的账户原样透传 legacy')
})

test('writeOverrides 只写本机文件，不动 DSH 原件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zcode-aq-'))
  const legacyFile = join(dir, 'ai-quota.json')
  const localFile = join(dir, 'overrides.json')
  writeFileSync(legacyFile, JSON.stringify({ accounts: { gw: { currency: 'CNY' } } }), 'utf8')

  writeOverrides({ gw: { carryOver: { month: '2026-11', amount: 12.5 } } }, { path: localFile })
  // DSH 原件没被碰
  assert.deepEqual(JSON.parse(readFileSync(legacyFile, 'utf8')), { accounts: { gw: { currency: 'CNY' } } })
  // 本机文件有了，读取合并后 carryOver 生效、currency 继承
  const merged = readOverrides({
    legacy: readLegacyOverrides({ path: legacyFile }),
    local: readLocalOverrides({ path: localFile }),
  })
  assert.equal(merged.gw.currency, 'CNY')
  assert.deepEqual(merged.gw.carryOver, { month: '2026-11', amount: 12.5 })
})

test('writeOverrides 合并已有本机项、null 删除、目录不存在也能写', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'zcode-aq-')), 'nested', 'overrides.json')
  writeOverrides({ a: { label: 'X' }, b: { label: 'Y' } }, { path: file })
  const removed = writeOverrides({ b: null, a: { color: 'blue' } }, { path: file })
  assert.equal(removed.b, undefined)
  assert.deepEqual(removed.a, { label: 'X', color: 'blue' })
})

test('文件缺失/坏 JSON 静默返回空对象', () => {
  assert.deepEqual(readLegacyOverrides({ path: join(tmpdir(), 'no-such-legacy.json') }), {})
  assert.deepEqual(readLocalOverrides({ path: join(tmpdir(), 'no-such-local.json') }), {})
  assert.deepEqual(readOverrides({ legacy: {}, local: {} }), {})
})

test('applyOverrides 不允许改 id', () => {
  const merged = applyOverrides(
    [{ id: 'gw', type: 'litellm' }],
    { gw: { id: 'hacked', label: 'X' } },
  )
  assert.equal(merged[0].id, 'gw')
  assert.equal(merged[0].label, 'X')
})
