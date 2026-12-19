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
    top1: 0.7,
    top2: 0.5,
    top: [{ expert: 'demo', title: '正文行高与字号', rel: 'references/a.md', score: 0.7, summary: '行高与字号口径' }],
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
  assert.match(result.text, /库内命中度 91\/100（测试）/)
})

test('词法回退时不带参考分', async (t) => {
  const library = await tempLibrary(t)
  await makeLibraryWithDemo(library)
  const lookup = createToolDefinitions(library, { retrieve: retrieveStub('lexical') }).find(
    (tool) => tool.name === 'lookup_expert_knowledge',
  )
  const result = await lookup.execute({ query: '行高' })
  assert.doesNotMatch(result.text, /未评估/, '词法回退不写「未评估」')
  assert.doesNotMatch(result.text, /库内命中度 \d+\/100/, '不编匹配度数字')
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

test('限定 expert 时，匹配度按本次交付候选重算，不带全库 top1', async (t) => {
  const library = await tempLibrary(t)
  await makeLibraryWithDemo(library)
  const retrieve = async () => ({
    mode: 'vector',
    lowConfidence: false,
    close: false,
    top1: 0.82,
    top2: 0.8,
    top: [{ expert: 'demo', title: '正文行高与字号', rel: 'references/a.md', score: 0.66, summary: '行高与字号口径' }],
  })
  const lookup = createToolDefinitions(library, { retrieve }).find((tool) => tool.name === 'lookup_expert_knowledge')
  const result = await lookup.execute({ query: '行高', expert: 'demo' })
  assert.match(result.text, /库内命中度 80\/100（测试）/, '应当是 0.66 换算的 80 分')
  assert.ok(!result.text.includes('匹配度 100'), '不能显示全库 0.82 换算的 100 分')
})

test('低于 80 且未确认：给候选标题与路径，但不给正文，要求先问', async (t) => {
  const library = await tempLibrary(t)
  await makeLibraryWithDemo(library)
  const lowStub = async () => ({
    mode: 'vector', lowConfidence: false, close: false, top1: 0.6, top2: 0.5,
    top: [{ expert: 'demo', title: '正文行高与字号', rel: 'references/a.md', score: 0.6, summary: '行高与字号口径' }],
  })
  const lookup = createToolDefinitions(library, { retrieve: lowStub }).find((x) => x.name === 'lookup_expert_knowledge')
  const gated = await lookup.execute({ query: '行高' })
  assert.equal(gated.count, 1, '低分仍给候选，但不给正文')
  assert.equal(gated.missing, true, '<60 标缺失')
  assert.equal(gated.gated, 'low', '低档标记要能被 output schema 接受')
  assert.match(gated.text, /档位：≤80（未达直出线）/)
  assert.match(gated.text, /候选 1 条（只给标题与路径）/)
  assert.match(gated.text, /^    读 /m, '要给出可读路径，让用户能自己判断')
  assert.match(gated.text, /相关度低，可能不对口/)
  assert.match(gated.text, /这一轮必须把/)
})


test('裁决二四点：59 / 60 / 80 / 81 的候选择与直出线', async (t) => {
  const library = await tempLibrary(t)
  await makeLibraryWithDemo(library)
  const cases = [
    { top1: 0.6145, pct: 59, missing: true, gated: true },
    { top1: 0.619, pct: 60, missing: false, gated: true },
    { top1: 0.6587, pct: 80, missing: false, gated: true },
    { top1: 0.662, pct: 81, missing: false, gated: false },
  ]
  for (const c of cases) {
    const stub = async () => ({
      mode: 'vector', lowConfidence: false, close: false, top1: c.top1, top2: c.top1 - 0.05,
      top: [{ expert: 'demo', title: '正文行高与字号', rel: 'references/a.md', score: c.top1, summary: '行高与字号口径' }],
    })
    const lookup = createToolDefinitions(library, { retrieve: stub }).find((x) => x.name === 'lookup_expert_knowledge')
    const result = await lookup.execute({ query: '行高' })
    assert.match(result.text, new RegExp(`库内命中度 ${c.pct}/100`), `显示分应为 ${c.pct}`)
    assert.equal(result.missing, c.missing, `${c.pct} 分的 missing`)
    if (c.gated) {
      assert.equal(result.gated, 'low', `${c.pct} 分要走低分档`)
      assert.match(result.text, /档位：≤80（未达直出线）/)
      assert.equal(result.count, 1)
    } else {
      assert.equal(result.gated, undefined, '81 分直出，不挂 low')
      assert.match(result.text, /找到相关资料/)
    }
  }
})
