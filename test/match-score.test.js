import test from 'node:test'
import assert from 'node:assert/strict'
import { matchScoreNote, tierNote } from '../lib/tools.js'

const RE = /^库内命中度 \d+\/100（测试）$/
const vector = (top1) => ({ top1, mode: 'vector' })

test('向量分可用时输出参考分，且按 p_hit 公式取整', () => {
  const note = matchScoreNote(vector(0.6))
  assert.match(note, RE)
  // 2.5.1：0.40–0.62 线性；s=0.6 → 55，0.62→60、0.66→80 两个锚点不变
  assert.equal(note, '库内命中度 55/100（测试）')
})

test('分数越高参考分越高，且落在 0-100', () => {
  const pick = (s) => Number(matchScoreNote(vector(s)).match(/(\d+)\/100/)[1])
  const low = pick(0.3)
  const mid = pick(0.5)
  const high = pick(0.7)
  assert.ok(low >= 0 && high <= 100)
  assert.ok(low < mid && mid < high)
})

test('词法回退不显示命中度，也不编数字', () => {
  assert.equal(matchScoreNote({ top1: 0.6, mode: 'lexical' }), '')
  assert.equal(matchScoreNote({ top1: 0.6 }), '')
  assert.equal(tierNote({ top1: 0.6, mode: 'lexical' }), '')
})

test('没有可用分数时整行不出现，不写「未评估」', () => {
  assert.equal(matchScoreNote(null), '')
  assert.equal(matchScoreNote(vector(undefined)), '')
  assert.equal(matchScoreNote(vector(Number.NaN)), '')
  assert.equal(tierNote(null), '')
  assert.equal(tierNote(vector(undefined)), '')
  assert.equal(tierNote(vector(Number.NaN)), '')
})

test('文案不出现「可信」「正确」这类结论词', () => {
  const note = matchScoreNote(vector(0.9))
  assert.ok(!note.includes('可信'), '不应把相似度说成可信')
  assert.ok(!note.includes('正确'), '不应把相似度说成正确')
  assert.ok(note.includes('测试'), '必须标明是测试值')
})

test('两档：<80 一律先问用户、≥80 可直出（60 这条旧线已撤）', () => {
  assert.match(tierNote(vector(0.507)), /^档位：≤80（29\/100）/)
  assert.match(tierNote(vector(0.507)), /继续查库得等用户点头/)
  assert.match(tierNote(vector(0.507)), /按通用知识或联网作答/) // 低分不再禁止作答
  assert.match(tierNote(vector(0.653)), /^档位：≤80（77\/100）/)
  assert.match(tierNote(vector(0.66)), /^档位：≤80（80\/100）/) // 恰好 80 不直出
  assert.match(tierNote(vector(0.661)), /^档位：≤80（80\/100）/) // 四舍五入到 80 仍不放行
  assert.match(tierNote(vector(0.662)), /^档位：>80（81\/100）/)
  assert.match(tierNote(vector(0.847)), /^档位：>80（100\/100）/)
  assert.doesNotMatch(tierNote(vector(0.847)), /未核验|可信度/)
})
