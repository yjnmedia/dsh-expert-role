// 思考翻译的分段规则：按空行切段、超长再切、只有完整段落才送去翻。
// 直接从 client bundle 里取 cotFragments，避免为了测试再复制一份实现。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const start = source.indexOf('    function cotFragments(')
const end = source.indexOf('    function cotCachePut(')
assert.ok(start > 0 && end > start, 'client.js 里应能找到 cotFragments')
const cotFragments = new Function(`${source.slice(start, end)}; return cotFragments`)()

test('按空行切段，流式尾巴不算完整', () => {
  const text = 'First paragraph.\n\nSecond paragraph.'
  const parts = cotFragments(text, true, 2000)
  assert.equal(parts.length, 2)
  assert.equal(parts[0].text, 'First paragraph.')
  assert.equal(parts[0].suffix, '\n\n')
  assert.equal(parts[0].complete, true)
  assert.equal(parts[1].text, 'Second paragraph.')
  assert.equal(parts[1].suffix, '')
  assert.equal(parts[1].complete, false)
})

test('流式结束后最后一段也可翻', () => {
  const parts = cotFragments('Alpha.\n\nBeta.', false, 2000)
  assert.deepEqual(
    parts.map((part) => part.complete),
    [true, true],
  )
})

test('超长段落按空白切开，且不丢字符', () => {
  const text = `${'word '.repeat(120)}tail`
  const parts = cotFragments(text, false, 100)
  assert.ok(parts.length > 1, '超长段落应被切开')
  assert.ok(
    parts.every((part) => part.complete),
    '切出来的每一块都可翻',
  )
  assert.equal(parts.map((part) => part.text + part.suffix).join(''), text)
})

test('原文（含空白与换行）能原样拼回去', () => {
  const text = 'First line.\n\nSecond  paragraph with  spaces.\n\n\nThird.'
  const parts = cotFragments(text, false, 2000)
  assert.equal(parts.map((part) => part.text + part.suffix).join(''), text)
})
