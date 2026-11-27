import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CONSULT_RULE_NAME,
  INGEST_RULE_NAME,
  INGEST_RULE_TEXT,
  registerPrompt,
  setPromptMode,
} from '../lib/prompt.js'

function collector() {
  const sections = []
  const ctx = {
    systemPrompt: {
      section(spec) {
        sections.push(spec)
        return () => {
          spec.removed = true
        }
      },
    },
  }
  return { ctx, sections }
}

test('注册两段：查库规则 + 入库规则链接', () => {
  const { ctx, sections } = collector()
  const dispose = registerPrompt(ctx)
  assert.equal(sections.length, 2)
  assert.deepEqual(
    sections.map((s) => s.name),
    [CONSULT_RULE_NAME, INGEST_RULE_NAME],
  )
  assert.ok(sections[1].order > sections[0].order)
  dispose()
  assert.ok(sections.every((s) => s.removed))
})

test('入库规则在任何模式下都指向标准文件', () => {
  for (const mode of ['auto', 'on-request', 'off']) {
    setPromptMode(mode)
    assert.ok(INGEST_RULE_TEXT.includes('08-专业技术/expert-library/references/kb-content-admission-standard.md'))
    assert.ok(INGEST_RULE_TEXT.includes('expert_rule_read'))
    assert.ok(INGEST_RULE_TEXT.includes('40 字'))
  }
  setPromptMode('on-request')
})

test('宿主没有 systemPrompt 服务时不报错', () => {
  assert.equal(typeof registerPrompt({}), 'function')
})
