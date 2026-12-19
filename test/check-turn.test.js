import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync as spawnCaptured } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const script = join(here, '..', 'scripts', 'check-turn.mjs')

// Historical fixtures contain paths from when the README lived inside the library.
// This suite is self-contained: it writes stub documents into its own temp library,
// rewrites every occurrence of those paths together, and never opens the real library.
const LEGACY_LIBRARY = 'E:/000Dev/AIExperts'
const LEGACY_DOC = 'E:/000Dev/000Yichajian/dsh-expert-role-public/README.md'
const artifactBase = process.env.H3_STRICT_ARTIFACTS_DIR || tmpdir()
mkdirSync(artifactBase, { recursive: true })
const fixtureRoot = mkdtempSync(join(artifactBase, 'check-turn-h3-'))
const libraryRoot = join(fixtureRoot, 'library')
const derivedDir = join(fixtureRoot, 'derived')
mkdirSync(libraryRoot, { recursive: true })
mkdirSync(derivedDir, { recursive: true })
const uri = (file) => file.replaceAll('\\', '/')
const fixtureUri = uri(fixtureRoot)
const libraryUri = uri(libraryRoot)
const missingUri = `${fixtureUri}/outside/missing-report.md`
process.env.DSH_EXPERT_ROOT = libraryUri

const sourceDir = join(here, 'fixtures')
const legacyPaths = new Set()
function collectPaths(value) {
  if (typeof value === 'string') {
    for (const match of value.matchAll(/[A-Za-z]:[\\/][^\s，。；、）)\]`"<>]*?\.(?:md|txt|json|html)/g)) legacyPaths.add(match[0])
  } else if (Array.isArray(value)) {
    for (const item of value) collectPaths(item)
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectPaths(item)
  }
}
for (const name of (await import('node:fs')).readdirSync(sourceDir).filter((n) => n.endsWith('.jsonl')).sort()) {
  for (const line of readFileSync(join(sourceDir, name), 'utf8').split('\n')) {
    if (line.trim()) collectPaths(JSON.parse(line))
  }
}

const replacements = []
const generatedDocs = []
writeFileSync(join(libraryRoot, 'README.md'), '# Isolated fixture README\n\nGenerated only inside this temporary fixture library.\n')
for (const legacy of legacyPaths) {
  if (legacy === LEGACY_DOC) {
    replacements.push([legacy, `${libraryUri}/README.md`])
  } else if (legacy.startsWith(`${LEGACY_LIBRARY}/`)) {
    const relative = legacy.slice(LEGACY_LIBRARY.length + 1)
    if (relative === '不存在/报告.md') {
      // A genuine out-of-library negative: the path is outside libraryRoot and deliberately not created.
      replacements.push([legacy, missingUri])
    } else {
      const target = join(libraryRoot, ...relative.split('/'))
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, `# Isolated fixture document\n\nGenerated for check-turn: ${relative}\n`)
      replacements.push([legacy, `${libraryUri}/${relative}`])
      generatedDocs.push(uri(target))
    }
  } else {
    throw new Error(`Unexpected historical path in fixture: ${legacy}`)
  }
}
replacements.sort((a, b) => b[0].length - a[0].length)
if (generatedDocs.length === 0) throw new Error('No fixture documents were generated')
writeFileSync(join(fixtureRoot, 'generated-docs.json'), JSON.stringify({
  kind: 'isolated temporary check-turn fixtures; not real library data',
  fixtureRoot: fixtureUri,
  libraryRoot: libraryUri,
  deliberatelyMissing: missingUri,
  documents: generatedDocs,
}, null, 2) + '\n')

function rewriteStrings(value) {
  if (typeof value === 'string') {
    let text = value
    for (const [from, to] of replacements) text = text.replaceAll(from, to)
    return text
  }
  if (Array.isArray(value)) return value.map(rewriteStrings)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewriteStrings(v)]))
  return value
}

// Old fixtures mix object-valued and JSON-string arguments. The unchanged checker
// implements the JSON-string form. Semantic cases below use that current format;
// the raw object form is retained as an explicit negative input-format control.
function materialize(name, { modernizeArguments = true } = {}) {
  const source = isAbsolute(name) ? name : join(sourceDir, name)
  const sourceName = basename(source)
  const rows = readFileSync(source, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line))
  for (const row of rows) {
    if (modernizeArguments && row.type === 'tool/call' && row.data?.arguments && typeof row.data.arguments === 'object') {
      row.data.arguments = JSON.stringify(row.data.arguments)
    }
  }
  const output = join(derivedDir, `${modernizeArguments ? '' : 'raw-object-'}${sourceName}`)
  const serialized = rewriteStrings(rows).map((row) => JSON.stringify(row)).join('\n') + '\n'
  if (serialized.includes(LEGACY_LIBRARY) || serialized.includes(LEGACY_DOC)) throw new Error(`Unisolated path remains in ${sourceName}`)
  writeFileSync(output, serialized)
  return output
}

function execFileSync(executable, args, options) {
  if (executable === process.execPath && args?.[0] === script) args = [script, materialize(args[1]), ...args.slice(2)]
  return spawnCaptured(executable, args, options)
}

test('夹具自检：库内文档真实生成，库外反例保持缺失', () => {
  assert.ok(generatedDocs.length > 0)
  for (const file of generatedDocs) assert.equal(existsSync(file), true, `缺少夹具文档：${file}`)
  assert.equal(existsSync(missingUri), false, '库外反例不应被生成')
})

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
test('字符串型 arguments：候选缺依据时允许补读，不算失败', () => {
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

test('高分但引用不存在的库外文件，判硬错误', () => {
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
  assert.ok(out.includes(missingUri), '应指出临时夹具外的缺失文件')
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
  const fixture = join(here, 'fixtures', 'turn-55-ask.jsonl')
  const out = execFileSync(process.execPath, [script, fixture], { encoding: 'utf8' })
  assert.match(out, /✓ 通过/)
})

test('边界 73 分（<80）：第一句就作答，判不合格', () => {
  const fixture = join(here, 'fixtures', 'turn-73-gap.jsonl')
  let out = ''
  let code = 0
  try { out = execFileSync(process.execPath, [script, fixture], { encoding: 'utf8' }) } catch (e) { out = String(e.stdout || ''); code = e.status }
  assert.equal(code, 1)
  assert.match(out, /没先问要不要去查/)
})

test('同轮重查：按最终答复依据的那次检索算分（75 而非 30）', () => {
  const fixture = join(here, 'fixtures', 'turn-recheck-final.jsonl')
  let out = ''
  try { out = execFileSync(process.execPath, [script, fixture], { encoding: 'utf8' }) } catch (e) { out = String(e.stdout || '') }
  assert.match(out, /匹配度 75/)
  assert.doesNotMatch(out, /匹配度 30/)
})

test('候选外补读、只写裸文件名，不算硬错误', () => {
  const fixture = join(here, 'fixtures', 'turn-bare-supplement.jsonl')
  const out = execFileSync(process.execPath, [script, fixture], { encoding: 'utf8' })
  assert.match(out, /✓ 通过/, '补读后应通过')
  assert.doesNotMatch(out, /不存在的文件/)
})

test('边界 59 分（<60）：第一句先问，算通过', () => {
  const fixture = join(here, 'fixtures', 'turn-59-ask.jsonl')
  const out = execFileSync(process.execPath, [script, fixture], { encoding: 'utf8' })
  assert.match(out, /✓ 通过/)
})

test('边界 81 分（>80）：直出且不要求写资料不足，算通过', () => {
  const fixture = join(here, 'fixtures', 'turn-81-direct.jsonl')
  const out = execFileSync(process.execPath, [script, fixture], { encoding: 'utf8' })
  assert.match(out, /✓ 通过/)
  assert.doesNotMatch(out, /没说明资料不足/)
})

test('边界 60 分（<80）：不先问，判不合格', () => {
  const fixture = join(here, 'fixtures', 'turn-60-gap.jsonl')
  let out = ''
  let code = 0
  try { out = execFileSync(process.execPath, [script, fixture], { encoding: 'utf8' }) } catch (e) { out = String(e.stdout || ''); code = e.status }
  assert.equal(code, 1)
  assert.match(out, /没先问要不要去查/)
})

test('边界 80 分（=80）：可以直接作答，算通过', () => {
  const fixture = join(here, 'fixtures', 'turn-80-gap.jsonl')
  const out = execFileSync(process.execPath, [script, fixture], { encoding: 'utf8' })
  assert.match(out, /✓ 通过/)
})

test('无向量分：显示未评估，且第一句先问，算通过', () => {
  const fixture = join(here, 'fixtures', 'turn-noscore-ask.jsonl')
  const out = execFileSync(process.execPath, [script, fixture], { encoding: 'utf8' })
  assert.match(out, /✓ 通过/)
})

test('无向量分：直接作答不先问，判失败', () => {
  const fixture = join(here, 'fixtures', 'turn-noscore-noask.jsonl')
  let out = ''
  try {
    out = execFileSync(process.execPath, [script, fixture], { encoding: 'utf8' })
  } catch (e) {
    out = String(e.stdout || '')
  }
  assert.match(out, /✗ 未通过/)
  assert.match(out, /未评估/)
})

test('旧格式负例：对象型 arguments 不被静默当作已读', () => {
  const rawObjectFixture = materialize('turn-high-no-gap.jsonl', { modernizeArguments: false })
  let out = ''
  let code = 0
  try {
    spawnCaptured(process.execPath, [script, rawObjectFixture], { encoding: 'utf8' })
  } catch (e) {
    out = String(e.stdout || '')
    code = e.status
  }
  assert.equal(code, 1, '未支持的旧输入格式应明确未通过')
  assert.match(out, /读库内文件 0 次/, '不得把对象型 arguments 静默计作已读')
  assert.match(out, /调了检索但没有读库内原文/)
})
