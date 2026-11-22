import test from 'node:test'
import assert from 'node:assert/strict'
import { matchScoreNote } from '../lib/tools.js'

const RE = /^资料匹配参考分 \d+\/100（测试）$/
const vector = (top1) => ({ top1, mode: 'vector' })

test('向量分可用时输出参考分，且按 p_hit 公式取整', () => {
  const note = matchScoreNote(vector(0.6))
  assert.match(note, RE)
  // p_hit = 1/(1+exp(10.54-17.05*0.6)) = 0.4231 → 42
  assert.equal(note, '资料匹配参考分 42/100（测试）')
})

test('分数越高参考分越高，且落在 0-100', () => {
  const pick = (s) => Number(matchScoreNote(vector(s)).match(/(\d+)\/100/)[1])
  const low = pick(0.3)
  const mid = pick(0.5)
  const high = pick(0.7)
  assert.ok(low >= 0 && high <= 100)
  assert.ok(low < mid && mid < high)
})

test('词法回退不显示参考分', () => {
  assert.equal(matchScoreNote({ top1: 0.6, mode: 'lexical' }), '')
  assert.equal(matchScoreNote({ top1: 0.6, mode: null }), '')
  assert.equal(matchScoreNote({ top1: 0.6 }), '')
})

test('没有可用分数时不显示参考分', () => {
  assert.equal(matchScoreNote(null), '')
  assert.equal(matchScoreNote(vector(undefined)), '')
  assert.equal(matchScoreNote(vector(Number.NaN)), '')
})

test('文案不出现「可信」「正确」这类结论词', () => {
  const note = matchScoreNote(vector(0.9))
  assert.ok(!note.includes('可信'), '不应把相似度说成可信')
  assert.ok(!note.includes('正确'), '不应把相似度说成正确')
  assert.ok(note.includes('测试'), '必须标明是测试值')
})
