import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { ExpertLibrary } from '../lib/library.js'
import { addIndexRow, inferMeta, ingestSource } from '../lib/ingest.js'
import { readRule } from '../lib/rule-gate.js'

const RULE_BODY = '# 入库标准（测试用）\n\n正文第一条，够长就行，说明这份资料解决什么问题、依据哪些来源、能怎么复用。\n\n## 参考文献\n\n[1] demo/references/index.md:1 — 演示索引\n'

// 统一模板的四个正文节（测试 fixture 必须写全，否则模板检查会拦）
const SECTIONS = '## 适用范围与关键结论\n\n适用于写提示词的场合；主结论是负面词放最后、权重 1.2。\n\n## 方法或查阅表\n\n先写正向词，再放负面词，权重 1.2。\n\n## 可复用模板或案例\n\n模板：<正向词>，<负面词>，权重 1.2。\n\n## 已知限制\n\n自查记录，未逐平台验证。\n\n'

async function seedRule(root) {
  const dir = join(root, '08-专业技术', 'expert-library', 'references')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'kb-content-admission-standard.md'), RULE_BODY, 'utf8')
}

async function gateOf(library) {
  const rule = await readRule(library)
  return { ruleReadId: rule.id, review: '这份资料补了负面词权重与顺序，依据是自查记录，可用于写提示词时直接复用，不必再翻旧稿。' }
}

async function seedExpert() {
  const root = await mkdtemp(join(tmpdir(), 'expert-ingest-'))
  const library = new ExpertLibrary(root)
  const dir = join(root, 'demo')
  await mkdir(join(dir, 'references'), { recursive: true })
  await writeFile(
    join(dir, 'manifest.json'),
    JSON.stringify({
      id: 'demo',
      title: '演示',
      description: '演示专家',
      topics: [{ id: 'prompt', title: '写提示词', whenToUse: '要写提示词时', files: [] }],
    }),
    'utf8',
  )
  await writeFile(join(dir, 'SKILL.md'), '---\nname: expert-demo\ndescription: 演示专家\n---\n\n正文\n', 'utf8')
  await writeFile(join(dir, 'references', 'index.md'), '# 演示 · 资料索引\n\n## 写提示词\n\n| 资料 | 路径 | 一句话 |\n|---|---|---|\n', 'utf8')
  await seedRule(root)
  return { root, library }
}

async function seedMaterial(root, name = '新调研', body = '# 提示词新发现\n\n负面词要放在最后，权重 1.2 更稳。第二句不取。首段再补几个字，凑够四十个字符，测试才认这份资料站得住。什么时候用：调负面词权重、又不确定顺序该怎么排的时候。\n\n' + SECTIONS + '## 参考文献\n\n[1] demo/references/index.md:1 — 演示索引\n') {
  const dir = join(root, 'materials', name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, '调研报告.md'), body, 'utf8')
  return dir
}

test('两次入库都不指定主题时复用同一个「未归类」', async () => {
  const { root, library } = await seedExpert()
  const gate = await gateOf(library)
  const one = await seedMaterial(root, '第一份')
  await ingestSource(library, { expert: 'demo', source: one, gate })
  const two = await seedMaterial(root, '第二份')
  await ingestSource(library, { expert: 'demo', source: two, gate })
  const m = JSON.parse(await readFile(join(root, 'demo', 'manifest.json'), 'utf8'))
  const unfiled = m.topics.filter((t) => t.id === 'unfiled' || t.title === '未归类')
  assert.equal(unfiled.length, 1)
  assert.equal(unfiled[0].files.length, 2)
})

test('inferMeta 取首行标题与首段首句', () => {
  const meta = inferMeta('# 提示词新发现\n\n负面词要放在最后。第二句不取。\n', '兜底名')
  assert.equal(meta.title, '提示词新发现')
  assert.equal(meta.summary, '负面词要放在最后。')
  assert.match(meta.useWhen, /提示词新发现/)
  assert.equal(inferMeta('没有标题的正文', '兜底名').title, '兜底名')
})

test('addIndexRow 插到对应主题表格末尾，没有主题就新开一节', () => {
  const base = '# 索引\n\n## 写提示词\n\n| 资料 | 路径 | 一句话 |\n|---|---|---|\n| 旧的 | `a` | 旧的一句话 |\n'
  const next = addIndexRow(base, '写提示词', '新的', 'b', '新的一句话')
  assert.ok(next.indexOf('| 旧的 |') < next.indexOf('| 新的 |'))
  const fresh = addIndexRow(base, '新主题', '新的', 'b', '新的一句话')
  assert.match(fresh, /## 新主题/)
  assert.match(fresh, /\| 新的 \| `b` \| 新的一句话 \|/)
})

test('没给 topic 就进「未归类」，推断字段标 auto', async () => {
  const { root, library } = await seedExpert()
  const dir = await seedMaterial(root)
  const result = await ingestSource(library, { expert: 'demo', source: dir, gate: await gateOf(library) })
  assert.equal(result.topic, '未归类')
  assert.deepEqual(result.autoFields, ['title', 'useWhen', 'summary'])

  const manifest = JSON.parse(await readFile(join(root, 'demo', 'manifest.json'), 'utf8'))
  const unfiled = manifest.topics.find((topic) => topic.title === '未归类')
  assert.equal(unfiled.files.length, 1)
  const rel = unfiled.files[0]
  assert.match(rel, /^references\//, '清单里存相对专家目录的路径')
  assert.ok(manifest.titles[rel], '中文标题记进 titles')
  assert.equal(manifest.autoEntries.length, 1)
  await assert.rejects(() => stat(dir), '原文已被移走，不留副本')
  assert.ok(await stat(join(root, 'demo', ...rel.split('/'))), '资料落到 references 下')

  const index = await readFile(join(root, 'demo', 'references', 'index.md'), 'utf8')
  assert.match(index, /## 未归类/)
  assert.match(index, /自动推断，可改/)
})

test('指定主题与元信息时不再标自动推断，重复登记不重复写', async () => {
  const { root, library } = await seedExpert()
  const dir = await seedMaterial(root)
  const first = await ingestSource(library, {
    expert: 'demo',
    gate: await gateOf(library),
    source: dir,
    topic: '写提示词',
    title: '提示词补充',
    useWhen: '要补负面词时',
    summary: '负面词放最后',
  })
  assert.deepEqual(first.autoFields, [])
  assert.equal(first.existed, false)

  const movedManifest = JSON.parse(await readFile(join(root, 'demo', 'manifest.json'), 'utf8'))
  const rel = movedManifest.topics[0].files[0]

  const second = await ingestSource(library, {
    expert: 'demo',
    gate: await gateOf(library),
    source: join(root, 'demo', ...rel.split('/')),
    topic: '写提示词',
  })
  assert.equal(second.existed, true)

  const manifest = JSON.parse(await readFile(join(root, 'demo', 'manifest.json'), 'utf8'))
  assert.deepEqual(manifest.topics[0].files, [rel])
  const index = await readFile(join(root, 'demo', 'references', 'index.md'), 'utf8')
  assert.equal(index.split(rel).length - 1, 1, '索引里只出现一次')
})

test('专家不存在或路径读不到都直接报错，不猜', async () => {
  const { library } = await seedExpert()
  await assert.rejects(() => ingestSource(library, { expert: 'nope', source: 'x' }), /专家不存在/)
  await assert.rejects(() => ingestSource(library, { expert: 'demo', source: 'E:/没有这个目录' }), /读不到这份资料/)
})

test('两级目录下的专家也能 ingest：manifest 路径要跟着大类走', async () => {
  const root = await mkdtemp(join(tmpdir(), 'expert-ingest-nested-'))
  const library = new ExpertLibrary(root)
  const dir = join(root, '04-内容生产', 'demo')
  await mkdir(join(dir, 'references'), { recursive: true })
  await writeFile(
    join(dir, 'manifest.json'),
    JSON.stringify({ id: 'demo', title: '演示', level1: '内容生产', topics: [] }),
    'utf8',
  )
  await writeFile(join(dir, 'SKILL.md'), '---\nname: expert-demo\n---\n', 'utf8')
  await seedRule(root)
  const source = join(root, '材料', '报告.md')
  await mkdir(join(root, '材料'), { recursive: true })
  await writeFile(source, '# 两级目录测试\n\n这份资料用来说明两级目录下的专家能不能正常入库，首段要讲清用途、对象、内容和依据，所以这里写满四十个字以上，让结构检查通过。什么时候用：验证两级目录下的专家能否正常入库、闸门是否照常生效的时候。\n\n' + SECTIONS + '## 参考文献\n\n[1] 08-专业技术/expert-library/references/kb-content-admission-standard.md:1 — 测试用标准\n', 'utf8')
  const result = await ingestSource(library, { expert: 'demo', source, title: '两级目录测试', gate: await gateOf(library) })
  assert.equal(result.expert, 'demo')
  assert.match(result.path, /^references\//)
  const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'))
  assert.ok(manifest.titles[result.path], '标题要写进 manifest')
  const index = await readFile(join(dir, 'references', 'index.md'), 'utf8')
  assert.ok(index.includes(result.path), '索引要写在大类目录下，而不是库根')
  await assert.rejects(stat(join(root, 'demo')), '库根下不该冒出同名专家目录')
})

test('入库写满三表：titles、summaries、index 都要有', async () => {
  const { root, library } = await seedExpert()
  const dir = await seedMaterial(root)
  const result = await ingestSource(library, { expert: 'demo', source: dir, gate: await gateOf(library) })
  const manifest = JSON.parse(await readFile(join(root, 'demo', 'manifest.json'), 'utf8'))
  assert.equal(manifest.titles[result.path], result.title, '标题进 titles')
  assert.equal(manifest.summaries[result.path], result.summary, '一句话结论进 summaries')
  const index = await readFile(join(root, 'demo', 'references', 'index.md'), 'utf8')
  assert.ok(index.includes(result.path), '索引里要有这一行')
})

test('中文标题不给 slug 时文件名可读，不再退化成 material-<时间戳>', async () => {
  const { root, library } = await seedExpert()
  const dir = await seedMaterial(root)
  const result = await ingestSource(library, { expert: 'demo', source: dir, gate: await gateOf(library) })
  assert.doesNotMatch(result.path, /material-/, '不能再用 material- 兜底')
  assert.match(result.path, /提示词新发现/, '文件名要能看出是什么资料')
})
