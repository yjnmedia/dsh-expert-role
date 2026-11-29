import test from 'node:test'
import assert from 'node:assert/strict'
import {
  askPendingOf,
  clearAskPending,
  noteAskPending,
  reportPrompt,
  reportsLowScore,
  resetAskGate,
  watchAskReports,
} from '../lib/ask-gate.js'

function fakeCtx() {
  const handlers = new Map()
  const ctx = {
    on(name, fn) {
      if (!handlers.has(name)) handlers.set(name, [])
      handlers.get(name).push(fn)
      return () => {}
    },
  }
  const emit = async (name, ...args) => {
    for (const fn of handlers.get(name) ?? []) await fn(...args)
  }
  return { ctx, emit }
}

const assistantEvent = (sessionId, text) => [
  { id: sessionId },
  { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } },
]

test('判据：既要写匹配度，也要问一句要不要继续', () => {
  assert.equal(reportsLowScore('匹配度 72/100（测试）\n要不要我按这几条继续？'), true)
  assert.equal(reportsLowScore('匹配度 72/100（测试）\n结论是行高 44。'), false)
  assert.equal(reportsLowScore('要不要我继续？'), false)
})

test('补的话里带分数、候选与问句', () => {
  const text = reportPrompt({ pct: 72, tips: ['[ui-design] 行高', '[reader] 字号'] })
  assert.match(text, /匹配度 72\/100/)
  assert.match(text, /\[ui-design\] 行高/)
  assert.match(text, /要不要我按这几条继续/)
  assert.match(text, /不要重复/)
})

test('这一轮报告了就不再补', async () => {
  resetAskGate()
  noteAskPending('s1', { pct: 70, tips: ['[a] x'] })
  const { ctx, emit } = fakeCtx()
  const off = watchAskReports(ctx)
  await emit('session/event', ...assistantEvent('s1', '匹配度 70/100，要不要我继续？'))
  const calls = []
  await emit('agent/turn-stopping', { agent: { session: { id: 's1' }, followup: async (m) => calls.push(m) } })
  assert.equal(calls.length, 0)
  assert.equal(askPendingOf('s1'), null)
  off()
})

test('这一轮没报告：补一次，并只说一次', async () => {
  resetAskGate()
  noteAskPending('s2', { pct: 62, tips: ['[b] y'] })
  const { ctx, emit } = fakeCtx()
  const off = watchAskReports(ctx)
  await emit('session/event', ...assistantEvent('s2', '行高 44，字号 14。'))
  const calls = []
  const agent = { session: { id: 's2' }, followup: async (m) => calls.push(m) }
  await emit('agent/turn-stopping', { agent })
  await emit('agent/turn-stopping', { agent })
  assert.equal(calls.length, 1, '同一轮最多补一次')
  assert.match(JSON.stringify(calls[0]), /匹配度 62\/100/)
  off()
})

test('没有低分记录时什么都不做', async () => {
  resetAskGate()
  const { ctx, emit } = fakeCtx()
  const off = watchAskReports(ctx)
  const calls = []
  await emit('agent/turn-stopping', { agent: { session: { id: 's3' }, followup: async (m) => calls.push(m) } })
  assert.equal(calls.length, 0)
  off()
})

test('用户点头后清记录，不再补', async () => {
  resetAskGate()
  noteAskPending('s4', { pct: 66 })
  clearAskPending('s4')
  const { ctx, emit } = fakeCtx()
  const off = watchAskReports(ctx)
  const calls = []
  await emit('agent/turn-stopping', { agent: { session: { id: 's4' }, followup: async (m) => calls.push(m) } })
  assert.equal(calls.length, 0)
  off()
})
