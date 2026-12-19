import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DOC_LIMIT, aggregateExperts, judgeFrom, decideExpert, readSourceText } from '../lib/classify.js'

const top = (rows) => rows.map(([expert, score]) => ({ expert, score, rel: `${expert}/references/x.md` }))

test('每位专家只留最高分，按分数排序', () => {
  const ranked = aggregateExperts(top([['a', 0.3], ['b', 0.6], ['a', 0.5]]))
  assert.deepEqual(ranked, [{ expert: 'b', score: 0.6 }, { expert: 'a', score: 0.5 }])
})

test('关键词模式下按比例算：长资料分数低但第二名明显更远，也判得出', () => {
  const weak = judgeFrom(top([['a', 0.37], ['b', 0.01]]), { mode: 'lexical' })
  assert.equal(weak.expert, 'a')
  assert.equal(weak.confident, true)
})

test('向量模式：领先不到 0.05 不算判得出（实测 72% 以下准确率）', () => {
  const verdict = judgeFrom(top([['a', 0.76], ['b', 0.73]]))
  assert.equal(verdict.confident, false)
})

test('分差够、分数够，判得出', () => {
  const verdict = judgeFrom(top([['a', 0.6], ['b', 0.1]]))
  assert.equal(verdict.expert, 'a')
  assert.equal(verdict.confident, true)
  assert.ok(Math.abs(verdict.margin - 0.5) < 1e-9)
})

test('两家咬得很紧，判不出来', () => {
  const verdict = judgeFrom(top([['a', 0.52], ['b', 0.51]]))
  assert.equal(verdict.confident, false)
})

test('分数太低，也判不出来', () => {
  const verdict = judgeFrom(top([['a', 0.05], ['b', 0.01]]))
  assert.equal(verdict.confident, false)
})

test('没结果就是判不出来', () => {
  const verdict = judgeFrom([])
  assert.equal(verdict.confident, false)
  assert.equal(verdict.expert, '')
})

test('不传 expert：判得出就用插件的判断', () => {
  const verdict = judgeFrom(top([['ai-image', 0.7], ['ui-design', 0.1]]))
  const decided = decideExpert({ verdict })
  assert.equal(decided.expert, 'ai-image')
  assert.equal(decided.overridden, false)
})

test('不传 expert：判不出来就交回用户，附最像的两位与新建建议，不自己建', () => {
  const verdict = judgeFrom(top([['ai-image', 0.5], ['ui-design', 0.49]]))
  assert.throws(
    () => decideExpert({ verdict, doc: { title: '公司官网的结构与技术栈', intro: '记录公司在建官网时选用的框架与分节。' } }),
    (error) => {
      assert.match(error.message, /判断不了/)
      assert.match(error.message, /ai-image/)
      assert.match(error.message, /ui-design/)
      assert.match(error.message, /建议 id/)
      assert.match(error.message, /等用户回/)
      assert.ok(!error.message.includes('已新建'))
      return true
    },
  )
})

test('显式指定、与插件判断一致：直接放行', () => {
  const verdict = judgeFrom(top([['player', 0.8], ['reader', 0.1]]))
  const decided = decideExpert({ provided: 'player', verdict })
  assert.equal(decided.expert, 'player')
  assert.equal(decided.overridden, false)
})

test('显式指定、与插件判断不同、没写理由：拒绝并说明插件判给谁', () => {
  const verdict = judgeFrom(top([['player', 0.8], ['reader', 0.1]]))
  assert.throws(() => decideExpert({ provided: 'reader', verdict }), (error) => {
    assert.match(error.message, /player/)
    assert.match(error.message, /override/)
    return true
  })
})

test('显式指定不同、理由太短：仍然拒绝', () => {
  const verdict = judgeFrom(top([['player', 0.8], ['reader', 0.1]]))
  assert.throws(() => decideExpert({ provided: 'reader', verdict, override: '不对' }), /至少 10 个字/)
})

test('显式指定不同、理由够：放行并记下理由', () => {
  const verdict = judgeFrom(top([['player', 0.8], ['reader', 0.1]]))
  const decided = decideExpert({ provided: 'reader', verdict, override: '这份讲阅读器长按选词，是 reader 的调性' })
  assert.equal(decided.expert, 'reader')
  assert.equal(decided.overridden, true)
  assert.match(decided.reason, /长按选词/)
})

test('插件判不出来时，指定谁就是谁，不算覆盖', () => {
  const verdict = judgeFrom(top([['player', 0.5], ['reader', 0.49]]))
  const decided = decideExpert({ provided: 'reader', verdict })
  assert.equal(decided.expert, 'reader')
  assert.equal(decided.overridden, true)
  assert.equal(decided.reason, '')
})

test('没有任何判断结果又没有 expert：拒绝', () => {
  assert.throws(() => decideExpert({}), /请传 expert/)
})

test('读资料正文：默认截 2000 字给判类用，limit:0 返回全文给闸门用', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-classify-limit-'))
  const file = join(root, 'long.md')
  const body = '# 长资料\n\n' + '正文'.repeat(1800) + '\n\n## 参考文献\n\n1. demo/references/index.md:1\n'
  await writeFile(file, body, 'utf8')
  assert.equal((await readSourceText(file)).length, DOC_LIMIT)
  const full = await readSourceText(file, { limit: 0 })
  assert.equal(full.length, body.length)
  assert.match(full, /## 参考文献/)
})

test('读资料正文：文件直接读，目录取第一份 .md', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-classify-'))
  const file = join(root, 'one.md')
  await writeFile(file, '# 标题\n\n正文', 'utf8')
  assert.match(await readSourceText(file), /正文/)

  const dir = join(root, 'pkg')
  await mkdir(join(dir, 'nested'), { recursive: true })
  await writeFile(join(dir, 'index.md'), '# 索引', 'utf8')
  await writeFile(join(dir, 'nested', 'real.md'), '# 真资料\n\n里面这段', 'utf8')
  assert.match(await readSourceText(dir), /里面这段/)
  assert.match(await readSourceText(join(root, 'missing')), /^$/)
})
