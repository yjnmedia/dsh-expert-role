import assert from 'node:assert/strict'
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
