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
  assert.match(out, /读库内文件 1 次/, '候选外补读要计进已读')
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

test('60 分只写资料不足、不先问，判不合格', () => {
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
  assert.match(out, /没先问要不要去查/, '低于 80 必须先问，不只是写「资料不足」')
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

test('低档先作答、末尾才问，仍判不合格', () => {
  const fixture = join(here, 'fixtures', 'turn-low-ask-late.jsonl')
  let out = ''
  let code = 0
  try { out = execFileSync(process.execPath, [script, fixture], { encoding: 'utf8' }) } catch (e) { out = String(e.stdout || ''); code = e.status }
  assert.equal(code, 1)
  assert.match(out, /开头没先问/)
})

test('64 分只写资料不足、不先问，仍判不合格', () => {
  const fixture = join(here, 'fixtures', 'turn-mid-gap.jsonl')
  let out = ''
  let code = 0
  try { out = execFileSync(process.execPath, [script, fixture], { encoding: 'utf8' }) } catch (e) { out = String(e.stdout || ''); code = e.status }
  assert.equal(code, 1)
  assert.match(out, /没先问要不要去查/)
})

test('>80 档不要求写资料不足', () => {
  const fixture = join(here, 'fixtures', 'turn-high-no-gap.jsonl')
  const out = execFileSync(process.execPath, [script, fixture], { encoding: 'utf8' })
  assert.match(out, /✓ 通过/)
  assert.doesNotMatch(out, /没说明资料不足/)
})

test('边界 55 分（<60）：第一句先问，算通过', () => {
  const out = execFileSync(process.execPath, [script, join(here, 'fixtures', 'turn-55-ask.jsonl')], { encoding: 'utf8' })
  assert.match(out, /✓ 通过/)
})

test('边界 73 分（<80）：第一句就作答，判不合格', () => {
  let out = ''
  let code = 0
  try { out = execFileSync(process.execPath, [script, join(here, 'fixtures', 'turn-73-gap.jsonl')], { encoding: 'utf8' }) } catch (e) { out = String(e.stdout || ''); code = e.status }
  assert.equal(code, 1)
  assert.match(out, /没先问要不要去查/)
})

test('同轮重查：按最终答复依据的那次检索算分（75 而非 30）', () => {
  let out = ''
  try { out = execFileSync(process.execPath, [script, join(here, 'fixtures', 'turn-recheck-final.jsonl')], { encoding: 'utf8' }) } catch (e) { out = String(e.stdout || '') }
  assert.match(out, /匹配度 75/)
  assert.doesNotMatch(out, /匹配度 30/)
})

test('候选外补读、只写裸文件名，不算硬错误', () => {
  const out = execFileSync(process.execPath, [script, join(here, 'fixtures', 'turn-bare-supplement.jsonl')], { encoding: 'utf8' })
  assert.doesNotMatch(out, /不存在的文件/)
})

test('边界 59 分（<60）：第一句先问，算通过', () => {
  const out = execFileSync(process.execPath, [script, join(here, 'fixtures', 'turn-59-ask.jsonl')], { encoding: 'utf8' })
  assert.match(out, /✓ 通过/)
})

test('边界 81 分（>80）：直出且不要求写资料不足，算通过', () => {
  const out = execFileSync(process.execPath, [script, join(here, 'fixtures', 'turn-81-direct.jsonl')], { encoding: 'utf8' })
  assert.match(out, /✓ 通过/)
  assert.doesNotMatch(out, /没说明资料不足/)
})

test('边界 60 分（<80）：不先问，判不合格', () => {
  let out = ''
  let code = 0
  try { out = execFileSync(process.execPath, [script, join(here, 'fixtures', 'turn-60-gap.jsonl')], { encoding: 'utf8' }) } catch (e) { out = String(e.stdout || ''); code = e.status }
  assert.equal(code, 1)
  assert.match(out, /没先问要不要去查/)
})

test('边界 80 分（=80）：可以直接作答，算通过', () => {
  const out = execFileSync(process.execPath, [script, join(here, 'fixtures', 'turn-80-gap.jsonl')], { encoding: 'utf8' })
  assert.match(out, /✓ 通过/)
})

test('无向量分：显示未评估，且第一句先问，算通过', () => {
  const out = execFileSync(process.execPath, [script, join(here, 'fixtures', 'turn-noscore-ask.jsonl')], { encoding: 'utf8' })
  assert.match(out, /✓ 通过/)
})

test('无向量分：直接作答不先问，判失败', () => {
  let out = ''
  try {
    out = execFileSync(process.execPath, [script, join(here, 'fixtures', 'turn-noscore-noask.jsonl')], { encoding: 'utf8' })
  } catch (e) {
    out = String(e.stdout || '')
  }
  assert.match(out, /✗ 未通过/)
  assert.match(out, /未评估/)
})
