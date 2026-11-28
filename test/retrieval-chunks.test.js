import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRetriever, docsOf, chunksOf } from '../lib/retrieval.js'
import { ExpertLibrary } from '../lib/library.js'

// 2026-11-29 用户报的问题：写在文档后半段的内容检索不到。
// 一份资料只建一个向量、只取前 1200 字，长文后面等于不存在。
// 现在按段切块建向量、取块内最高分，这里用「答案在文末」的样例卡住回归。

function longDoc(answer) {
  const filler = '这一段是铺垫，讲背景与名词解释，和要查的问题没有直接关系。'.repeat(30)
  return `# 长文样例\n\n## 开头\n\n${filler}\n\n## 文末\n\n${answer}\n`
}

test('块切分：第一块保持原标题+摘要+前 1200 字，正文可分多块', () => {
  const body = 'a'.repeat(3000)
  const chunks = chunksOf('标题甲', '摘要乙', body)
  assert.ok(chunks.length > 1, '长文应切成多块')
  assert.ok(chunks[0].includes('标题甲') && chunks[0].includes('摘要乙'))
  assert.ok(chunks[0].includes('a'.repeat(1200)), '第一块应含正文前 1200 字')
  for (const c of chunks) assert.ok(c.includes('标题甲'), '每块都要带标题，避免脱离上下文')
  assert.equal(chunksOf('标题', '摘要', '短文').length, 1, '短资料仍是一块')
})

test('答案写在文末时，块级检索能命中（旧逻辑只读前 1200 字，会漏）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chunk-ret-'))
  try {
    const docsDir = join(dir, 'demo', 'references')
    await mkdir(docsDir, { recursive: true })
    const answer = '缓存清理的默认上限是 5 GB，按最后访问时间做 LRU 淘汰。'
    await writeFile(join(docsDir, 'long.md'), longDoc(answer), 'utf8')
    const lib = new ExpertLibrary(dir)
    const retriever = await createRetriever({
      library: lib,
      experts: [
        {
          id: 'demo',
          title: '演示',
          level1: '界面与体验',
          titles: { 'references/long.md': '长文样例' },
          summaries: { 'references/long.md': '一篇很长的样例资料。' },
        },
      ],
      cachePath: join(dir, '.cache', 'docindex.json'),
      baseDir: join(dir, 'no-such-model'), // 走词面兜底，结果确定、不依赖模型文件
    })
    assert.equal(retriever.mode, 'lexical')
    const hit = await retriever.retrieve('缓存清理 上限 LRU 淘汰', { k: 1, useGroups: false })
    // 文末那段与原句高度重合；只读前 1200 字的话这里会是 0。
    assert.ok(hit.top[0].score > 0.6, `文末内容应被检索到，实际 ${hit.top[0].score}`)
    assert.equal(hit.top[0].rel, 'references/long.md')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('docsOf 给每份资料带上 chunks，且 text 与第一块一致', () => {
  const docs = docsOf(
    { expertDir: (id) => join(tmpdir(), 'no-such-expert', id) },
    [
      {
        id: 'demo',
        titles: { 'a.md': '标题甲' },
        summaries: { 'a.md': '摘要乙' },
      },
    ],
  )
  assert.equal(docs.length, 1)
  assert.ok(Array.isArray(docs[0].chunks))
  assert.equal(docs[0].text, docs[0].chunks[0])
})
