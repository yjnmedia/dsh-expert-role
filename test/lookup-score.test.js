import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { ExpertLibrary } from '../lib/library.js'
import { createToolDefinitions } from '../lib/tools.js'

// 这条用例跑的是「工具真的被调用时」的路径：
// 之前 2.3.26 在渲染段引用了一个没在该函数作用域声明的变量，单元测试全绿、真调用报
// `Error: retrieveMode is not defined`。所以要在这里把 execute 走一遍。
async function tempLibrary(t) {
  const base = join(process.cwd(), '.tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'lookup-score-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const library = new ExpertLibrary(root)
  await library.ensureRoot()
  return library
}

function retrieveStub(mode) {
  return async () => ({
    mode,
    lowConfidence: false,
    close: false,
    top1: 0.6,
    top2: 0.5,
    top: [{ expert: 'demo', title: '正文行高与字号', rel: 'references/a.md', score: 0.6, summary: '行高与字号口径' }],
  })
}

async function makeLibraryWithDemo(library) {
  const create = createToolDefinitions(library).find((tool) => tool.name === 'expert_create')
  await create.execute({ id: 'demo', title: '演示专家', description: '测试用' })
}

test('lookup 命中时带参考分，且不因未声明变量报错', async (t) => {
  const library = await tempLibrary(t)
  await makeLibraryWithDemo(library)
  const lookup = createToolDefinitions(library, { retrieve: retrieveStub('vector') }).find(
    (tool) => tool.name === 'lookup_expert_knowledge',
  )
  const result = await lookup.execute({ query: '行高' })
  assert.ok(result.count > 0, '应当命中')
  assert.match(result.text, /资料匹配参考分 42\/100（测试）/)
})

test('词法回退时不带参考分', async (t) => {
  const library = await tempLibrary(t)
  await makeLibraryWithDemo(library)
  const lookup = createToolDefinitions(library, { retrieve: retrieveStub('lexical') }).find(
    (tool) => tool.name === 'lookup_expert_knowledge',
  )
  const result = await lookup.execute({ query: '行高' })
  assert.ok(!result.text.includes('资料匹配参考分'), '词法回退不应显示参考分')
})

test('lookup 命中时写一条 kind:lookup 的 trace', async (t) => {
  const library = await tempLibrary(t)
  await makeLibraryWithDemo(library)
  const lookup = createToolDefinitions(library, { retrieve: retrieveStub('vector') }).find(
    (tool) => tool.name === 'lookup_expert_knowledge',
  )
  await lookup.execute({ query: '行高', expert: 'demo' })
  await new Promise((r) => setTimeout(r, 50))
  const file = join(library.root, '.trace', 'trace.jsonl')
  const text = await readFile(file, 'utf8')
  const lines = text.trim().split('\n').map((line) => JSON.parse(line))
  const hit = lines.find((row) => row.kind === 'lookup')
  assert.ok(hit, '应当写一条 lookup 记录')
  assert.equal(hit.expert, 'demo')
  assert.equal(hit.hits, 1)
  assert.equal(hit.reminded, false)
})
