import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { checkBeforeIngest, createResearchPlan, libraryDocs } from '../lib/research-plan.js'

const TITLE = '阅读器长按选词触发 AI 检索的时机'
const BODY = [
  '# 阅读器长按选词触发 AI 检索的时机',
  '',
  '长按选词后先等手指抬起，再判断是否打开 AI 检索面板，避免选区手柄拖动期间误触发。',
  '必须同时检查当前选区非空、阅读器仍在前台、用户没有取消手势。',
  '这条经验只适用于自有阅读器，不适用于外部应用浮窗。',
  '',
].join('\n')
const ARTICLE = { title: TITLE, summary: BODY }

async function withRoot(fn) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-layout-dedupe-'))
  try {
    return await fn(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function put(root, dir, name = 'long-press-ai.md') {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, name), BODY, 'utf8')
}

test('两级目录：旧资料参与查重，调研登记与入库前对账都能拦住无增量', async () => {
  await withRoot(async (root) => {
    await put(root, join(root, '01-平台与阅读', 'reader', 'references'))
    const docs = await libraryDocs(root)
    assert.equal(docs.length, 1)
    assert.equal(docs[0].rel, '01-平台与阅读/reader/references/long-press-ai.md')
    assert.equal(docs[0].title, TITLE)

    const planText = `${TITLE}\n${BODY}`
    await assert.rejects(() => createResearchPlan(root, { sessionId: 'layout-a', goal: planText }), /已经有很接近的资料/)
    const { plan } = await createResearchPlan(root, { sessionId: 'layout-b', goal: planText, increment: '补触控笔抬起事件的差异' })
    assert.equal(plan.increment, '补触控笔抬起事件的差异')

    await assert.rejects(() => checkBeforeIngest(root, 'layout-c', ARTICLE), /入库被拦下/)
    const checked = await checkBeforeIngest(root, 'layout-d', { ...ARTICLE, increment: '补触控笔抬起事件的差异' })
    assert.equal(checked.ready, true)
    assert.equal(checked.dupes[0].rel, '01-平台与阅读/reader/references/long-press-ai.md')
  })
})

test('两级查重同时看见平铺与分类两份资料，并忽略候选区、模型和缓存区', async () => {
  await withRoot(async (root) => {
    await put(root, join(root, 'reader', 'references'))
    await put(root, join(root, '02-交互与界面', 'reader-ui', 'references'))
    const clean = await libraryDocs(root)
    assert.deepEqual(clean.map((doc) => doc.rel).sort(), [
      '02-交互与界面/reader-ui/references/long-press-ai.md',
      'reader/references/long-press-ai.md',
    ])

    await put(root, join(root, '.experience-candidates', 'exports'), 'candidate.md')
    await put(root, join(root, '.experience-candidates', 'references'), 'not-a-doc.md')
    await put(root, join(root, 'models', 'reader', 'references'), 'model.md')
    await put(root, join(root, '.cache', 'reader', 'references'), 'cache.md')
    await put(root, join(root, '.hidden', 'references'), 'hidden.md')
    await mkdir(join(root, '.trace', 'research'), { recursive: true })
    await writeFile(join(root, '.trace', 'research', 'session.json'), `${JSON.stringify(ARTICLE)}\n`, 'utf8')
    await mkdir(join(root, '01-分类', 'references'), { recursive: true })
    await writeFile(join(root, '01-分类', 'references', 'not-an-expert.md'), BODY, 'utf8')
    const docs = await libraryDocs(root)
    assert.equal(docs.length, 2)
    assert.ok(docs.every((doc) => !doc.rel.startsWith('.') && !doc.rel.startsWith('models/')))
  })
})

test('平铺布局行为不回归：无增量仍拦，有增量仍留下重复候选给审核', async () => {
  await withRoot(async (root) => {
    await put(root, join(root, 'reader-old', 'references'))
    await assert.rejects(() => createResearchPlan(root, { sessionId: 'flat-a', goal: `${TITLE}\n${BODY}` }), /已经有很接近的资料/)
    const checked = await checkBeforeIngest(root, 'flat-b', { ...ARTICLE, increment: '新增触控笔抬手的边界条件' })
    assert.equal(checked.ready, true)
    assert.equal(checked.dupes.length, 1)
  })
})
