import test from 'node:test'
import assert from 'node:assert/strict'
import { matchScoreNote, tierNote } from '../lib/tools.js'

const RE = /^匹配度 \d+\/100（测试）$/
const vector = (top1) => ({ top1, mode: 'vector' })

test('向量分可用时输出参考分，且按 p_hit 公式取整', () => {
  const note = matchScoreNote(vector(0.6))
  assert.match(note, RE)
  // 重锚定后：s=0.62→60、0.66→80；s=0.6 → 48
  assert.equal(note, '匹配度 48/100（测试）')
})

test('分数越高参考分越高，且落在 0-100', () => {
  const pick = (s) => Number(matchScoreNote(vector(s)).match(/(\d+)\/100/)[1])
  const low = pick(0.3)
  const mid = pick(0.5)
  const high = pick(0.7)
  assert.ok(low >= 0 && high <= 100)
  assert.ok(low < mid && mid < high)
})

test('词法回退只显示「匹配度未评估」，不编数字', () => {
  assert.match(matchScoreNote({ top1: 0.6, mode: 'lexical' }), /匹配度未评估/)
  assert.match(matchScoreNote({ top1: 0.6 }), /匹配度未评估/)
  assert.doesNotMatch(matchScoreNote({ top1: 0.6, mode: 'lexical' }), /\d+\/100/)
})

test('没有可用分数时不编数字，只显示未评估', () => {
  assert.match(matchScoreNote(null), /匹配度未评估/)
  assert.match(matchScoreNote(vector(undefined)), /匹配度未评估/)
  assert.match(matchScoreNote(vector(Number.NaN)), /匹配度未评估/)
})

test('文案不出现「可信」「正确」这类结论词', () => {
  const note = matchScoreNote(vector(0.9))
  assert.ok(!note.includes('可信'), '不应把相似度说成可信')
  assert.ok(!note.includes('正确'), '不应把相似度说成正确')
  assert.ok(note.includes('测试'), '必须标明是测试值')
})

test('三档：<60 要先问用户、60–80 要说明不足、>80 可直出', () => {
  assert.match(tierNote(vector(0.507)), /^档位：<60（9\/100）/)
  assert.match(tierNote(vector(0.507)), /再问用户要不要按调研流程去查/)
  assert.match(tierNote(vector(0.653)), /^档位：60–80（77\/100）/)
  assert.match(tierNote(vector(0.653)), /资料不足，缺/)
  assert.match(tierNote(vector(0.847)), /^档位：>80（100\/100）/)
  assert.doesNotMatch(tierNote(vector(0.847)), /未核验|可信度/)
})

test('三档：词法模式与无分数给出「未评估、按缺资料处理」', () => {
  assert.match(tierNote({ top1: 0.9, mode: 'lexical' }), /档位：未评估/)
  assert.match(tierNote({ top1: 0.9, mode: 'lexical' }), /按缺资料处理/)
  assert.match(tierNote(null), /档位：未评估/)
})
