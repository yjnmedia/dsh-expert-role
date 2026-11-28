import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import test from 'node:test'

import {
  GATED_TOOLS,
  SERIAL_BLOCKED,
  noteResearchRead,
  noteRuleVersion,
  researchGuard,
  resetResearchGate,
} from '../lib/research-gate.js'

const call = (name, sessionId) => ({
  name,
  arguments: {},
  ...(sessionId === undefined ? {} : { agent: { session: { id: sessionId } } }),
})

const parallel = researchGuard({ researchMode: () => 'parallel' })
const serial = researchGuard({ researchMode: () => 'serial' })

test.beforeEach(() => resetResearchGate())

test('四个派发入口都在拦，别的工具不碰', () => {
  assert.deepEqual([...GATED_TOOLS].sort(), ['expert_dispatch', 'expert_workspace', 'subagent', 'workflow'])
  assert.deepEqual([...SERIAL_BLOCKED].sort(), [...GATED_TOOLS].sort())
  noteRuleVersion('kb-admission@aaaaaaaa')
  for (const name of ['lookup_expert_knowledge', 'ops_bash', 'expert_ingest', 'expert_rule_read']) {
    assert.equal(parallel(call(name, 's1')), undefined, `${name} 不该被拦`)
  }
})

test('串行：即使读过规则也拒，理由说明是设置所致、可改成并行', () => {
  noteRuleVersion('kb-admission@aaaaaaaa')
  noteResearchRead('s1', 'kb-admission@aaaaaaaa')
  for (const name of ['subagent', 'workflow', 'expert_dispatch', 'expert_workspace']) {
    const denial = serial(call(name, 's1'))
    assert.ok(denial, `${name} 串行下应当拒绝`)
    assert.match(denial.reason, /设置/)
    assert.match(denial.reason, /串行/)
    assert.match(denial.reason, /改成并行/)
    assert.doesNotMatch(denial.reason, /不许开子智能体/)
  }
})

test('串行：读没读规则都一样拒（不需要先读再去派）', () => {
  noteRuleVersion('kb-admission@aaaaaaaa')
  assert.ok(serial(call('subagent', 's1')))
  assert.ok(serial(call('subagent', 's2')))
})

test('并行：没读过规则，派分身被拒，理由只指向 expert_rule_read（不写死不许派）', () => {
  noteRuleVersion('kb-admission@aaaaaaaa')
  const denial = parallel(call('subagent', 's1'))
  assert.ok(denial, '应当拒绝')
  assert.match(denial.reason, /expert_rule_read/)
  assert.match(denial.reason, /expert_ingest/)
  assert.doesNotMatch(denial.reason, /不许开子智能体/)
})

test('并行：读过且版本一致，放行', () => {
  noteRuleVersion('kb-admission@aaaaaaaa')
  noteResearchRead('s1', 'kb-admission@aaaaaaaa')
  assert.equal(parallel(call('subagent', 's1')), undefined)
})

test('并行：读的是旧版，仍拒绝', () => {
  noteRuleVersion('kb-admission@bbbbbbbb')
  noteResearchRead('s1', 'kb-admission@aaaaaaaa')
  assert.ok(parallel(call('workflow', 's1')))
})

test('并行：别的会话读过，本会话没读，照样拒绝', () => {
  noteRuleVersion('kb-admission@aaaaaaaa')
  noteResearchRead('s1', 'kb-admission@aaaaaaaa')
  assert.ok(parallel(call('expert_dispatch', 's2')))
})

test('并行：读标准时不带版本，按当前版本记，放行', () => {
  noteRuleVersion('kb-admission@aaaaaaaa')
  noteResearchRead('s1')
  assert.equal(parallel(call('expert_workspace', 's1')), undefined)
})

test('并行：取不到会话标识，按拒绝处理（宁可拦错）', () => {
  noteRuleVersion('kb-admission@aaaaaaaa')
  assert.ok(parallel(call('subagent')))
})

test('设置没传：默认按串行处理', () => {
  noteRuleVersion('kb-admission@aaaaaaaa')
  noteResearchRead('s1', 'kb-admission@aaaaaaaa')
  const guard = researchGuard()
  assert.match(guard(call('subagent', 's1')).reason, /串行/)
})

// —— 写文件闸门：模型自己调写文件工具、.md、项目 .tmp、内容像资料，四条同时满足才拒 ——

const longDoc = (extra = '') =>
  [
    '# 某份资料的标题',
    '',
    '这份资料说明一个可复用的结论，适用对象和维护者是同一个人。什么时候用：要查这件事的时候。',
    '',
    '## 适用范围与关键结论',
    '',
    '- 结论一。',
    '',
    '## 方法或查阅表',
    '',
    '正文填充。'.repeat(400),
    extra,
    '',
    '## 已知限制',
    '',
    '只覆盖样例。',
    '',
    '## 参考文献',
    '',
    '- 08-专业技术/expert-library/references/kb-content-admission-standard.md:9 — 标准',
  ].join('\n')

const writeCall = (name, target, body, key = 'content') => ({
  name,
  arguments: { [key === 'patch' ? 'patch' : 'file_path']: target, [key]: body },
  agent: { session: { id: 's1' } },
})

const guard = researchGuard({ researchMode: () => 'parallel' })

test('写文件闸门：项目 .tmp 里写长资料被拒，理由指向 expert_ingest', () => {
  noteRuleVersion('kb-admission@aaaaaaaa')
  noteResearchRead('s1', 'kb-admission@aaaaaaaa')
  const target = resolve('.tmp', '某调研.md')
  const denial = guard(writeCall('write', target, longDoc()))
  assert.ok(denial, '长资料写进项目 .tmp 应当被拦')
  assert.match(denial.reason, /expert_ingest/)
  assert.match(denial.reason, /research_note/)
})

test('写文件闸门：短草稿、.txt、项目正文目录、系统临时目录都放行', () => {
  noteRuleVersion('kb-admission@aaaaaaaa')
  noteResearchRead('s1', 'kb-admission@aaaaaaaa')
  assert.equal(guard(writeCall('write', resolve('.tmp', 'scratch.md'), longDoc().slice(0, 300))), undefined)
  assert.equal(guard(writeCall('write', resolve('.tmp', 'scratch.txt'), longDoc())), undefined)
  assert.equal(guard(writeCall('write', resolve('docs', '某资料.md'), longDoc())), undefined)
  const sys = `${tmpdir()}\\.tmp\\sample.md`
  assert.equal(guard(writeCall('write', sys, longDoc())), undefined)
})

test('写文件闸门：edit 与 apply_patch 也按同一口径拦', () => {
  noteRuleVersion('kb-admission@aaaaaaaa')
  noteResearchRead('s1', 'kb-admission@aaaaaaaa')
  const target = resolve('.tmp', '改一份.md')
  assert.ok(guard(writeCall('edit', target, longDoc(), 'new_string')), 'edit 长正文应被拦')
  const patch = `*** Begin Patch\n*** Add File: ${target}\n+${longDoc()}\n*** End Patch\n`
  assert.ok(guard({ name: 'apply_patch', arguments: { patch }, agent: { session: { id: 's1' } } }), 'apply_patch 应被拦')
})

test('写文件闸门：带参考文献但没有两个模板节，不算资料，放行', () => {
  noteRuleVersion('kb-admission@aaaaaaaa')
  noteResearchRead('s1', 'kb-admission@aaaaaaaa')
  const body = longDoc().replace(/## 适用范围与关键结论[\s\S]*?## 方法或查阅表/, '## 随便一节')
  assert.equal(guard(writeCall('write', resolve('.tmp', 'x.md'), body)), undefined)
})
