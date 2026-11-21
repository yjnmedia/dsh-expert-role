import { test } from 'node:test'
import assert from 'node:assert/strict'
import { guessExpert } from '../lib/attribution.js'

const experts = [
  { id: 'ui-design', title: '视觉设计专家' },
  { id: 'ui-interaction', title: '界面交互专家' },
  { id: 'reader', title: '阅读器专家' },
]

test('会话提到唯一专家时给出建议', () => {
  const guess = guessExpert('这份资料我写进了 references，归到视觉设计专家。', experts)
  assert.equal(guess.expert, 'ui-design')
  assert.equal(guess.confident, true)
})

test('只写 id 也算提到', () => {
  assert.equal(guessExpert('结论：归 reader。', experts).expert, 'reader')
})

test('提到好几位且分不清时不给建议', () => {
  const guess = guessExpert('可以放视觉设计专家，也可以放界面交互专家。', experts)
  assert.equal(guess.expert, '')
  assert.equal(guess.confident, false)
  assert.match(guess.reason, /你判断/)
})

test('一位都没提时不猜，交给用户', () => {
  const guess = guessExpert('我写了两份资料在桌面。', experts)
  assert.equal(guess.expert, '')
  assert.equal(guess.confident, false)
})
