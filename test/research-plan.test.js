import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  addNote,
  checkBeforeIngest,
  createResearchPlan,
  fingerprint,
  listPlans,
  loadPlan,
  nextSteps,
  similarity,
} from '../lib/research-plan.js'

async function makeRoot() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-research-'))
  await mkdir(join(root, 'ai-x', 'references'), { recursive: true })
  return root
}

test('指纹与相似度：相同文本为 1，不同文本为 0', () => {
  const a = fingerprint('安卓安装包被系统安装器拦截，怎么绕过校验')
  assert.equal(similarity(a, a), 1)
  assert.equal(similarity(a, fingerprint('阅读器分页与字重调整')), 0)
})

test('登记调研：写入会话文件，能读回、能列出', async () => {
  const root = await makeRoot()
  const { plan } = await createResearchPlan(root, {
    sessionId: 's1',
    goal: '安卓 adb 安装被系统拦截怎么绕',
    questions: ['弹系统安装器是哪个开关', '校验器在哪一层'],
  })
  assert.equal(plan.questions.length, 2)
  assert.equal(plan.questions[0].id, 'q1')
  const back = await loadPlan(root, 's1')
  assert.equal(back.goal, plan.goal)
  const all = await listPlans(root)
  assert.equal(all.length, 1)
})

test('库里已有相近资料：不给 increment 就拒绝，给了才建', async () => {
  const root = await makeRoot()
  await writeFile(
    join(root, 'ai-x', 'references', 'adb-install-verify.md'),
    ['# adb 安装被系统安装器拦截的六类绕法', '', '校验器在 PackageManager 层，可用 verifier_verify_adb_installs 关闭。', ''].join('\n'),
    'utf8',
  )
  await assert.rejects(
    () => createResearchPlan(root, { sessionId: 's1', goal: 'adb 安装被系统安装器拦截的绕法' }),
    /已经有很接近的资料/,
  )
  const { plan } = await createResearchPlan(root, {
    sessionId: 's1',
    goal: 'adb 安装被系统安装器拦截的绕法',
    increment: '补 ColorOS 16 上的差异',
  })
  assert.equal(plan.increment, '补 ColorOS 16 上的差异')
})

test('回填结论：没登记先拒；来源为空也拒', async () => {
  const root = await makeRoot()
  await assert.rejects(() => addNote(root, 's1', { conclusion: 'x', source: 'y' }), /先调 research_plan/)
  await createResearchPlan(root, { sessionId: 's1', goal: '查一件事', questions: ['a', 'b'] })
  await assert.rejects(() => addNote(root, 's1', { conclusion: '查到了', source: '' }), /来源不能为空/)
  const { note } = await addNote(root, 's1', { conclusion: '查到了', source: 'https://example.com', covers: ['q1'] })
  assert.equal(note.id, 'n1')
})

test('下一步：未覆盖的必答点排前面，排除项不再推荐', async () => {
  const root = await makeRoot()
  const { plan } = await createResearchPlan(root, {
    sessionId: 's1',
    goal: '两件事',
    questions: [{ text: '第一个必答点' }, { text: '第二个必答点' }],
  })
  const first = await addNote(root, 's1', { conclusion: '第一个查清了', source: 'https://a.example', covers: ['q1'] })
  assert.deepEqual(first.next.requiredLeft, ['第二个必答点'])
  assert.equal(first.next.covered.length, 1)
  const second = await addNote(root, 's1', {
    conclusion: '第二个查清了',
    source: 'https://b.example',
    effect: 'cover',
    covers: ['q2'],
  })
  assert.deepEqual(second.next.requiredLeft, [])
  assert.equal(second.next.done, true)
  const excluded = await addNote(root, 's1', {
    conclusion: '这条路线走不通',
    source: 'https://c.example',
    effect: 'exclude',
  })
  assert.ok(excluded.next.excluded.includes('这条路线走不通'))
  assert.equal(plan.questions.length, 2)
})

test('入库对账：有在开调研但没回填、或必答点没覆盖，都拦', async () => {
  const root = await makeRoot()
  await createResearchPlan(root, { sessionId: 's1', goal: '查三件事', questions: ['甲', '乙'] })
  await assert.rejects(() => checkBeforeIngest(root, 's1', { title: '资料' }), /一条结论都没回填/)
  await addNote(root, 's1', { conclusion: '甲查清了', source: 'https://a.example', covers: ['q1'] })
  await assert.rejects(() => checkBeforeIngest(root, 's1', { title: '资料' }), /还有 1 个必答点没覆盖/)
  await addNote(root, 's1', { conclusion: '乙查清了', source: 'https://b.example', covers: ['q2'] })
  const ok = await checkBeforeIngest(root, 's1', { title: '资料' })
  assert.equal(ok.ready, true)
})

test('入库对账：没登记调研时，与库里资料重合就要 increment', async () => {
  const root = await makeRoot()
  await writeFile(
    join(root, 'ai-x', 'references', 'same-topic.md'),
    ['# 阅读器分页与字重调整', '', '分页按字数估算，字号行高联动。', ''].join('\n'),
    'utf8',
  )
  await assert.rejects(
    () => checkBeforeIngest(root, 's2', { title: '阅读器分页与字重调整', summary: '分页按字数估算' }),
    /已经有很接近的资料/,
  )
  const ok = await checkBeforeIngest(root, 's2', {
    title: '阅读器分页与字重调整',
    summary: '分页按字数估算',
    increment: '补 2026-11 的新版系统字体缩放',
  })
  assert.equal(ok.ready, true)
  await rm(root, { recursive: true, force: true })
})

test('三个调研工具的返回值都落在各自声明的 output schema 里（宿主按 additionalProperties:false 校验）', async () => {
  const { ExpertLibrary } = await import('../lib/library.js')
  const { createToolDefinitions } = await import('../lib/tools.js')
  const root = await makeRoot()
  await writeFile(join(root, 'ai-x', 'references', 'note.md'), '# 甲方\n\n' + '内容。'.repeat(40) + '\n')
  const library = new ExpertLibrary(root)
  const tools = Object.fromEntries(createToolDefinitions(library).map((tool) => [tool.name, tool]))
  const exec = { agent: { session: { id: 'schema-check' } } }

  const plan = await tools.research_plan.execute(
    { goal: '安卓 adb 安装被系统拦截怎么绕', questions: [{ text: '开关在哪' }, { text: '校验器在哪层' }] },
    exec,
  )
  const note = await tools.research_note.execute(
    { conclusion: '改 verifier 开关可绕', source: 'https://example.com/doc', effect: 'cover', covers: ['q1'] },
    exec,
  )
  const next = await tools.research_next.execute({}, exec)

  for (const [name, value] of [['research_plan', plan], ['research_note', note], ['research_next', next]]) {
    const allowed = new Set(Object.keys(tools[name].output.schema.properties || {}))
    const extra = Object.keys(value).filter((key) => !allowed.has(key))
    assert.deepEqual(extra, [], `${name} 返回了 schema 没声明的字段：${extra.join(',')}`)
  }
})
