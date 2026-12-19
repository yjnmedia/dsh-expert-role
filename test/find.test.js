import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ExpertLibrary, MISSING_GUIDE } from '../lib/library.js'
import { createExpertProvider } from '../lib/provider.js'
import { createToolDefinitions } from '../lib/tools.js'

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'expert-find-'))
  const library = new ExpertLibrary(root)
  await library.ensureRoot()
  await mkdir(join(root, 'ui-design', 'references'), { recursive: true })
  await writeFile(
    join(root, 'ui-design', 'SKILL.md'),
    ['---', 'name: expert-ui-design', 'description: 界面与交互资料库', '---', '', '# 界面与交互', ''].join('\n'),
    'utf8',
  )
  await writeFile(
    join(root, 'ui-design', 'manifest.json'),
    JSON.stringify({
      id: 'ui-design',
      title: '界面与交互',
      description: '界面与交互资料库',
      topics: [{ id: 'typography', title: '排版与字号', whenToUse: '要定字号、行高时', files: ['E:\\docs\\typography.md'] }],
    }, null, 2),
    'utf8',
  )
  await writeFile(
    join(root, 'ui-design', 'references', 'index.md'),
    ['# 界面与交互 · 资料索引', '', '| 资料 | 路径 | 一句话 |', '|---|---|---|', '| 提示形态调研 | `E:\\docs\\feedback` | 完成提示选哪种形态 |'].join('\n'),
    'utf8',
  )
  const tools = Object.fromEntries(createToolDefinitions(library).map((tool) => [tool.name, tool]))
  return { root, library, tools }
}

test('expert_find 命中主题与索引行', async () => {
  const { tools } = await setup()
  const hitTopic = await tools.expert_find.execute({ query: '行高' }, {})
  // 没接向量检索时算不出相关度，按 <60 处理：只给候选、missing 为真（2026-12-08 裁决二）。
  assert.equal(hitTopic.missing, true)
  assert.ok(hitTopic.count >= 1 && hitTopic.count <= 3)
  assert.match(hitTopic.text, /排版与字号/)
  assert.match(hitTopic.text, /未算出相关度/)

  const hitIndex = await tools.expert_find.execute({ query: '提示形态' }, {})
  assert.equal(hitIndex.missing, true)
  assert.ok(hitIndex.count >= 1 && hitIndex.count <= 3)
  assert.match(hitIndex.text, /提示形态调研/)
})

test('expert_find 查不到时给出两个选项并要求先问用户', async () => {
  const { tools } = await setup()
  const miss = await tools.expert_find.execute({ query: '视频编码 码率' }, {})
  assert.equal(miss.missing, true)
  assert.equal(miss.count, 0)
  assert.match(miss.text, /本次未找到足够相关的资料/)
  assert.match(miss.text, /A：/)
  assert.match(miss.text, /B：/)
  assert.match(miss.text, /先问用户/)
})

test('expert_find 可以限定专家，空关键词直接判缺', async () => {
  const { tools } = await setup()
  const scoped = await tools.expert_find.execute({ query: '行高', expert: 'ui-design' }, {})
  assert.equal(scoped.missing, true)
  assert.ok(scoped.count >= 1 && scoped.count <= 3)
  const blank = await tools.expert_find.execute({ query: '  ' }, {})
  assert.equal(blank.missing, true)
})

test('provider 返回的正文一定带兜底说明，且不重复追加', async () => {
  const { library } = await setup()
  const provider = createExpertProvider(library)
  const [candidate] = await provider.list({ cwd: '.' })
  const definition = await provider.get(candidate)
  assert.ok(definition.content.includes('资料库没覆盖时'))
  assert.equal(definition.content.split(MISSING_GUIDE).length, 2)
})

test('同一份资料从语义、主题、索引三条路进来只算一条候选', async () => {
  const root = await mkdtemp(join(tmpdir(), 'expert-dedupe-'))
  const library = new ExpertLibrary(root)
  await library.ensureRoot()
  await mkdir(join(root, 'ui-design', 'references', 'ergonomics'), { recursive: true })
  await writeFile(join(root, 'ui-design', 'references', 'ergonomics', 'README.md'), '# 人体工学\n正文', 'utf8')
  await writeFile(
    join(root, 'ui-design', 'SKILL.md'),
    ['---', 'name: expert-ui-design', 'description: 界面资料库', '---', '', '# 界面', ''].join('\n'),
    'utf8',
  )
  await writeFile(
    join(root, 'ui-design', 'manifest.json'),
    JSON.stringify({
      id: 'ui-design',
      title: '界面',
      description: '界面资料库',
      topics: [{ id: 'output', title: '输出排版', whenToUse: '写正文时', files: ['references/ergonomics'] }],
    }, null, 2),
    'utf8',
  )
  await writeFile(
    join(root, 'ui-design', 'references', 'index.md'),
    ['| 资料 | 路径 | 一句话 |', '|---|---|---|', '| 人体工学 | `references/ergonomics` | 输出排版 |'].join('\n'),
    'utf8',
  )
  const abs = join(root, 'ui-design', 'references', 'ergonomics')
  const hooks = {
    retrieve: async () => ({
      top: [{ expert: 'ui-design', rel: 'references/ergonomics', title: '人体工学', summary: '', score: 0.7 }],
      all: [{ expert: 'ui-design', rel: 'references/ergonomics', title: '人体工学', summary: '', score: 0.7 }],
      mode: 'vector', top1: 0.7, top2: 0.4,
    }),
  }
  const tools = Object.fromEntries(createToolDefinitions(library, hooks).map((t) => [t.name, t]))
  const out = await tools.lookup_expert_knowledge.execute({ query: '输出排版' }, {})
  assert.equal(out.count, 1, '三条来源指向同一目录，只能算 1 条')
  assert.equal((out.text.match(/读 /g) ?? []).length, 1, '只应给出一条可读路径')
  assert.ok(abs)
})

test('交付条数按截断后的列表算，显示与 count 一致', async () => {
  const root = await mkdtemp(join(tmpdir(), 'expert-trunc-'))
  const library = new ExpertLibrary(root)
  await library.ensureRoot()
  await mkdir(join(root, 'ui-design', 'references'), { recursive: true })
  await writeFile(
    join(root, 'ui-design', 'SKILL.md'),
    ['---', 'name: expert-ui-design', 'description: 界面', '---', '', '# 界面', ''].join('\n'),
    'utf8',
  )
  const docs = Array.from({ length: 10 }, (_, i) => ({
    expert: 'ui-design',
    rel: `references/d${i}.md`,
    title: `资料${i}`,
    summary: '',
    score: 0.9 - i * 0.01,
  }))
  for (const d of docs) await writeFile(join(root, 'ui-design', d.rel), '# x', 'utf8')
  await writeFile(join(root, 'ui-design', 'manifest.json'), JSON.stringify({ id: 'ui-design', title: '界面', description: 'x', topics: [] }))
  const hooks = { retrieve: async () => ({ top: docs, all: docs, mode: 'vector', top1: 0.9, top2: 0.89 }) }
  const tools = Object.fromEntries(createToolDefinitions(library, hooks).map((t) => [t.name, t]))
  const out = await tools.lookup_expert_knowledge.execute({ query: '资料' }, {})
  assert.equal(out.count, 8, '最多交付 8 条')
  assert.match(out.text, /命中 \d+ 条（相似度/)
  assert.equal((out.text.match(/读 /g) ?? []).length, 8, '显示条数与 count 一致')
})

test('没有 README 的目录：目录与主题指向同一入口只算一条', async () => {
  const root = await mkdtemp(join(tmpdir(), 'expert-noreadme-'))
  const library = new ExpertLibrary(root)
  await library.ensureRoot()
  await mkdir(join(root, 'ui-design', 'references', 'bundle'), { recursive: true })
  await writeFile(join(root, 'ui-design', 'references', 'bundle', 'a.md'), '# a', 'utf8')
  await writeFile(
    join(root, 'ui-design', 'SKILL.md'),
    ['---', 'name: expert-ui-design', 'description: 界面', '---', '', '# 界面', ''].join('\n'),
    'utf8',
  )
  await writeFile(
    join(root, 'ui-design', 'manifest.json'),
    JSON.stringify({ id: 'ui-design', title: '界面', description: 'x', topics: [{ id: 'b', title: '打包资料', whenToUse: '看打包', files: ['references/bundle'] }] }),
  )
  const doc = { expert: 'ui-design', rel: 'references/bundle', title: '打包资料', summary: '', score: 0.7 }
  const hooks = { retrieve: async () => ({ top: [doc], all: [doc], mode: 'vector', top1: 0.7, top2: 0.6 }) }
  const tools = Object.fromEntries(createToolDefinitions(library, hooks).map((t) => [t.name, t]))
  const out = await tools.lookup_expert_knowledge.execute({ query: '打包资料' }, {})
  assert.equal(out.count, 1, '目录与主题同一入口只算一条')
})

test('目录与已登记的独立子文件不合并', async () => {
  const root = await mkdtemp(join(tmpdir(), 'expert-subfile-'))
  const library = new ExpertLibrary(root)
  await library.ensureRoot()
  await mkdir(join(root, 'ui-design', 'references', 'bundle'), { recursive: true })
  await writeFile(join(root, 'ui-design', 'references', 'bundle', 'README.md'), '# r', 'utf8')
  await writeFile(join(root, 'ui-design', 'references', 'bundle', 'detail.md'), '# d', 'utf8')
  await writeFile(
    join(root, 'ui-design', 'SKILL.md'),
    ['---', 'name: expert-ui-design', 'description: 界面', '---', '', '# 界面', ''].join('\n'),
    'utf8',
  )
  await writeFile(join(root, 'ui-design', 'manifest.json'), JSON.stringify({ id: 'ui-design', title: '界面', description: 'x', topics: [] }))
  const docs = [
    { expert: 'ui-design', rel: 'references/bundle', title: '打包', summary: '', score: 0.8 },
    { expert: 'ui-design', rel: 'references/bundle/detail.md', title: '细节', summary: '', score: 0.7 },
  ]
  const hooks = { retrieve: async () => ({ top: docs, all: docs, mode: 'vector', top1: 0.8, top2: 0.7 }) }
  const tools = Object.fromEntries(createToolDefinitions(library, hooks).map((t) => [t.name, t]))
  const out = await tools.lookup_expert_knowledge.execute({ query: '打包' }, {})
  assert.equal(out.count, 2, '目录与独立子文件是两份，不合并')
})

test('expert_find 低分只给候选，不给正文', async () => {
  const root = await mkdtemp(join(tmpdir(), 'expert-find-gate-'))
  const library = new ExpertLibrary(root)
  await library.ensureRoot()
  await mkdir(join(root, 'ui-design', 'references'), { recursive: true })
  await writeFile(join(root, 'ui-design', 'references', 'low.md'), '# 低分资料\n正文', 'utf8')
  await writeFile(
    join(root, 'ui-design', 'SKILL.md'),
    ['---', 'name: expert-ui-design', 'description: 界面资料库', '---', '', '# 界面', ''].join('\n'),
    'utf8',
  )
  const hooks = {
    retrieve: async () => ({
      top: [{ expert: 'ui-design', rel: 'references/low.md', title: '低分资料', summary: '', score: 0.5 }],
      all: [{ expert: 'ui-design', rel: 'references/low.md', title: '低分资料', summary: '', score: 0.5 }],
      mode: 'vector', top1: 0.5, top2: 0.3,
    }),
  }
  const tools = Object.fromEntries(createToolDefinitions(library, hooks).map((t) => [t.name, t]))
  const blocked = await tools.expert_find.execute({ query: '低分资料' }, {})
  assert.equal(blocked.count, 1, '<60 仍给候选，但不给正文')
  assert.equal(blocked.missing, true, '<60 标缺失')
  assert.equal(blocked.gated, 'low')
  // 2026-12-08 裁决二：<60 候选收到最多 3 条，每条标「相关度低，可能不对口」。
  assert.match(blocked.text, /档位：≤80（未达直出线）/)
  assert.match(blocked.text, /候选 1 条（只给标题与路径）/)
  assert.match(blocked.text, /相关度低，可能不对口/)
  assert.match(blocked.text, /读 .*references\/low\.md/)
  assert.match(blocked.text, /这一轮必须把/)
  // 2026-12-08 收身：低分不再有「同意后放行」的旁路，第二次调用同样只给候选。
  const again = await tools.expert_find.execute({ query: '低分资料' }, {})
  assert.equal(again.count, 1, '低分再问一次仍然只给候选')
  assert.equal(again.gated, 'low')
})
