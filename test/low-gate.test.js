import test from 'node:test'
import assert from 'node:assert/strict'
import { noteUserText, allowLow, resetLowGate } from '../lib/low-gate.js'

test('低档授权：明确指令解锁，问句不解锁', () => {
  resetLowGate()
  noteUserText('s1', '要不要按调研流程去查？')
  assert.equal(allowLow('s1'), false, '问句不算授权')
  noteUserText('s1', '去查')
  assert.equal(allowLow('s1'), true, '明确指令应解锁')
})

test('低档授权：按会话隔离，别的会话不受影响', () => {
  resetLowGate()
  noteUserText('a', '补一下')
  assert.equal(allowLow('a'), true)
  assert.equal(allowLow('b'), false)
})

test('低档授权：15 分钟后失效', () => {
  resetLowGate()
  const realNow = Date.now
  let t = 1_700_000_000_000
  Date.now = () => t
  try {
    noteUserText('s2', '补一份')
    assert.equal(allowLow('s2'), true)
    t += 15 * 60 * 1000 + 1
    assert.equal(allowLow('s2'), false, '过期后应重新上锁')
  } finally {
    Date.now = realNow
  }
})

test('低档授权：否定句不误判为同意', () => {
  resetLowGate()
  for (const s of ['先不用查', '不用补', '不要查']) noteUserText('s3', s)
  assert.equal(allowLow('s3'), false)
})
