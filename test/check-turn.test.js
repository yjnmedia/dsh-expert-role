import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const script = join(here, '..', 'scripts', 'check-turn.mjs')

test('覆盖断言没有检索依据时，check-turn 判不合格', () => {
  const fixture = join(here, 'fixtures', 'turn-assert-no-lookup.jsonl')
  let out = ''
  let code = 0
  try {
    out = execFileSync(process.execPath, [script, fixture], { encoding: 'utf8' })
  } catch (error) {
    out = String(error.stdout || '')
    code = error.status
  }
  assert.equal(code, 1, '应判未通过')
  assert.match(out, /覆盖断言缺检索依据/, '要指出缺检索依据')
})

test('没有覆盖断言时不误报', () => {
  const fixture = join(here, 'fixtures', 'turn-no-assert.jsonl')
  const out = execFileSync(process.execPath, [script, fixture], { encoding: 'utf8' })
  assert.doesNotMatch(out, /覆盖断言缺检索依据/)
})
test('候选缺依据时允许补读，不算失败', () => {
  const fixture = join(here, 'fixtures', 'turn-supplement.jsonl')
  const out = execFileSync(process.execPath, [script, fixture], { encoding: 'utf8' })
  assert.match(out, /有效补查 1 份/, '补读要记为有效补查')
  assert.match(out, /✓ 通过/, '补读不应判失败')
})

test('低分没读候选也没问要不要查，判不合格', () => {
  const fixture = join(here, 'fixtures', 'turn-low-no-ask.jsonl')
  let out = ''
  let code = 0
  try {
    out = execFileSync(process.execPath, [script, fixture], { encoding: 'utf8' })
  } catch (error) {
    out = String(error.stdout || '')
    code = error.status
  }
  assert.equal(code, 1, '应判未通过')
  assert.match(out, /没先问要不要去查/, '要指出低分没问')
})

test('低分不读候选但先问要不要查，算通过', () => {
  const fixture = join(here, 'fixtures', 'turn-low-ask.jsonl')
  const out = execFileSync(process.execPath, [script, fixture], { encoding: 'utf8' })
  assert.match(out, /✓ 通过/)
  assert.doesNotMatch(out, /没先问要不要去查/)
})

test('60–80 档没说明资料不足，判不合格', () => {
  const fixture = join(here, 'fixtures', 'turn-mid-no-gap.jsonl')
  let out = ''
  let code = 0
  try {
    out = execFileSync(process.execPath, [script, fixture], { encoding: 'utf8' })
  } catch (error) {
    out = String(error.stdout || '')
    code = error.status
  }
  assert.equal(code, 1, '应判未通过')
  assert.match(out, /没说明资料不足/, '要指出中档没说明不足')
})

test('高分但引用不存在的文件，判硬错误', () => {
  const fixture = join(here, 'fixtures', 'turn-hard-missing-file.jsonl')
  let out = ''
  let code = 0
  try {
    out = execFileSync(process.execPath, [script, fixture], { encoding: 'utf8' })
  } catch (error) {
    out = String(error.stdout || '')
    code = error.status
  }
  assert.equal(code, 1, '应判未通过')
  assert.match(out, /硬错误：引用了不存在的文件/, '要指出引用不存在')
})
