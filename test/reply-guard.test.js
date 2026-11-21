import test from 'node:test'
import assert from 'node:assert/strict'
import { validateReply, repairPrompt } from '../lib/reply-guard.js'

const good = ['结论：补了一份资料。', '证据：写了 references/a.md，登记了 index 与 manifest。', '待办：无。【不用你看】'].join('\n')

test('合格回话：三段齐、有标记、不需要建议', () => {
  const result = validateReply(good, { need: false })
  assert.equal(result.ok, true)
  assert.deepEqual(result.problems, [])
})

test('缺行 / 缺标记 / 要你看却没给清单，分别报出来', () => {
  assert.deepEqual(validateReply('结论：只写了结论', {}).problems, [
    'missing-证据',
    'missing-待办',
    'missing-marker',
  ])
  const needText = ['结论：缺两份。', '证据：查过。', '待办：【要你看·花额度】要不要补'].join('\n')
  assert.ok(validateReply(needText, {}).problems.includes('missing-advice'))
})

test('给了建议清单就算合格', () => {
  const text = ['结论：缺两份。', '证据：查过。', '待办：【要你看·花额度】要不要补', '建议：', '1. 补 a.md', '2. 补 b.md'].join('\n')
  const result = validateReply(text, { need: true })
  assert.equal(result.ok, true)
})

test('空回话单独报 empty', () => {
  assert.deepEqual(validateReply('   ', {}).problems, ['empty'])
})

test('纠正语只说格式，不重复内容', () => {
  const text = repairPrompt(['missing-marker', 'missing-advice'])
  assert.ok(text.includes('标记'))
  assert.ok(text.includes('建议'))
  assert.ok(text.includes('只重写这三行'))
})
