import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAnswerChecker } from '../lib/check-answer.js'

function makeLib() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'expert-answer-'))
  fs.mkdirSync(path.join(root, '01-示例', 'demo', 'references'), { recursive: true })
  const file = path.join(root, '01-示例', 'demo', 'references', 'token-table_20261124.md')
  fs.writeFileSync(file, '# 令牌\n\n| 名称 | 值 |\n')
  return { root, file, library: { root } }
}

test('隔离入口：引用不存在的绝对路径 → 硬错误', () => {
  const { library } = makeLib()
  const run = createAnswerChecker(library, { fs, path })
  const res = run.run({ answer: '见 E:/definitely/not/here/report.md' })
  assert.equal(res.ok, false)
  assert.match(res.hardErrors[0], /不存在的文件/)
})

test('隔离入口：只写文件名且库里没有 → 硬错误', () => {
  const { library } = makeLib()
  const res = createAnswerChecker(library, { fs, path }).run({ answer: '见 不存在的报告.md' })
  assert.equal(res.ok, false)
  assert.match(res.hardErrors[0], /库里找不到/)
})

test('隔离入口：裸文件名在库里能找到 → 通过（可定位）', () => {
  const { library } = makeLib()
  const res = createAnswerChecker(library, { fs, path }).run({ answer: '见 token-table_20261124.md' })
  assert.equal(res.ok, true)
})

test('隔离入口：整段没有引用 → 只提示，不算硬错误', () => {
  const { library } = makeLib()
  const res = createAnswerChecker(library, { fs, path }).run({ answer: '控件高度统一用固定 height。' })
  assert.equal(res.ok, true)
  assert.match(res.warnings.join(), /没有写引用/)
})

test('隔离入口：正对照（真实文件 + 本轮读过）→ 通过且无「没读过」提示', () => {
  const { library, file } = makeLib()
  const res = createAnswerChecker(library, { fs, path }).run({ answer: `依据 ${file}`, readPaths: [file] })
  assert.equal(res.ok, true)
  assert.equal(res.warnings.filter((w) => w.includes('没读过')).length, 0)
})

test('隔离入口：引用真实文件但没传读取记录 → 提示无法确认（不假装通过）', () => {
  const { library, file } = makeLib()
  const res = createAnswerChecker(library, { fs, path }).run({ answer: `依据 ${file}` })
  assert.equal(res.ok, true)
  assert.match(res.warnings.join(), /未提供本轮读取记录/)
})
