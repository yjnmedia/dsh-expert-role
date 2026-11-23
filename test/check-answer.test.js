import assert from 'node:assert/strict'
import test from 'node:test'
import { checkAnswer, extractCitations } from '../lib/check-answer.js'

const exists = (p) => p.includes('真实存在')
const resolveBare = (name) => (name === 'only.md' ? ['E:/x/only.md'] : name === 'dup.md' ? ['E:/a/dup.md', 'E:/b/dup.md'] : [])

test('引用存在的绝对路径：通过', () => {
  const r = checkAnswer({ answer: '按 E:/x/真实存在.md 第 3 节。', exists, resolveBare })
  assert.equal(r.ok, true)
  assert.deepEqual(r.hardErrors, [])
})

test('引用不存在的绝对路径：硬错误', () => {
  const r = checkAnswer({ answer: '按 E:/x/不存在.md 的做法。', exists, resolveBare })
  assert.equal(r.ok, false)
  assert.match(r.hardErrors[0], /引用了不存在的文件/)
})

test('只写文件名且库里找不到：硬错误', () => {
  const r = checkAnswer({ answer: '依据 查无此.md 的结论。', exists, resolveBare })
  assert.equal(r.ok, false)
  assert.match(r.hardErrors[0], /库里找不到/)
})

test('只写文件名且库里唯一：通过', () => {
  const r = checkAnswer({ answer: '依据 only.md 的结论。', exists, resolveBare })
  assert.equal(r.ok, true)
})

test('同名多份只给提示不拦', () => {
  const r = checkAnswer({ answer: '依据 dup.md。', exists, resolveBare })
  assert.equal(r.ok, true)
  assert.match(r.warnings.join('\n'), /多份/)
})

test('本轮没读过的引用：提示', () => {
  const r = checkAnswer({ answer: '按 E:/x/真实存在.md。', exists, resolveBare, readPaths: ['E:/y/别的.md'] })
  assert.equal(r.ok, true)
  assert.match(r.warnings.join('\n'), /本轮没读过/)
})

test('本轮读过同一文件：不再提示', () => {
  const r = checkAnswer({ answer: '按 E:/x/真实存在.md。', exists, resolveBare, readPaths: ['E:/x/真实存在.md'] })
  assert.doesNotMatch(r.warnings.join('\n'), /本轮没读过/)
})

test('整段没有引用：提示', () => {
  const r = checkAnswer({ answer: '看着办就行。', exists, resolveBare })
  assert.equal(r.ok, true)
  assert.match(r.warnings.join('\n'), /没有写引用/)
})

test('抽取引用：绝对路径与裸文件名分开，且不重复', () => {
  const { absolute, bare } = extractCitations('见 E:/x/a.md，另见 b.md 与 a.md。')
  assert.deepEqual(absolute, ['E:/x/a.md'])
  assert.deepEqual(bare, ['b.md'])
})
