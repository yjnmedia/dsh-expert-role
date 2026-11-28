import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { ExpertLibrary } from '../lib/library.js'
import { ingestSource } from '../lib/ingest.js'
import { collectDocs, scanIntegrity, sha256 } from '../lib/integrity.js'
import { RULE_REL, checkTemplate, forgetReads, readRule, sectionsAfterReferences } from '../lib/rule-gate.js'

const STANDARD = [
  '# 入库标准（测试用）',
  '',
  '这份标准用来说明什么样的资料可以入库：首段要讲清用途、对象、内容和依据，至少四十个字。',
  '',
  '## 参考文献',
  '',
  '[1] 测试',
  '',
].join('\n')

const body = (extra = '') =>
  [
    '# 负面词权重',
    '',
    '这份资料说明负面词的顺序与权重怎么放，依据是自查记录，能直接复用到写提示词的场合。什么时候用：写文生图提示词、要压住某个词又不想把画面写坏的时候。',
    '',
    '## 适用范围与关键结论',
    '',
    '- 负面词放最后，权重 1.2。',
    '',
    '## 方法或查阅表',
    '',
    '- 先写正向词，再放负面词，权重 1.2。',
    '',
    '## 可复用模板或案例',
    '',
    '- 模板：`<正向词>，<负面词>，权重 1.2`。',
    '',
    '## 已知限制',
    '',
    '- 依据自查记录，未逐平台验证。',
    '',
    ...(extra ? [extra, ''] : []),
    '## 参考文献',
    '',
    '[1] demo/references/index.md:1 — 自查记录 2026-11-27',
    '',
  ].join('\n')

const REVIEW = '这份资料补了负面词权重与顺序，依据是自查记录，可复用到写提示词时，不必再翻旧稿重来一遍。'

async function seed() {
  const root = await mkdtemp(join(tmpdir(), 'expert-integrity-'))
  const library = new ExpertLibrary(root)
  const dir = join(root, 'demo')
  await mkdir(join(dir, 'references'), { recursive: true })
  await writeFile(
    join(dir, 'manifest.json'),
    JSON.stringify({ id: 'demo', title: '演示', topics: [{ id: 'prompt', title: '写提示词', files: [] }] }),
    'utf8',
  )
  await writeFile(join(dir, 'SKILL.md'), '---\nname: expert-demo\n---\n\n正文\n', 'utf8')
  await writeFile(
    join(dir, 'references', 'index.md'),
    '# 索引\n\n## 写提示词\n\n| 资料 | 路径 | 一句话 |\n|---|---|---|\n',
    'utf8',
  )
  const ruleDir = join(root, '08-专业技术', 'expert-library', 'references')
  await mkdir(ruleDir, { recursive: true })
  await writeFile(join(ruleDir, 'kb-content-admission-standard.md'), STANDARD, 'utf8')
  return { root, library, dir }
}

async function material(root, name, files) {
  const dir = join(root, '材料', name)
  await mkdir(dir, { recursive: true })
  for (const [file, text] of Object.entries(files)) await writeFile(join(dir, file), text, 'utf8')
  return dir
}

test('参考文献之后又追加节，模板检查拦下', () => {
  const appended = body() + '\n## 2026-11-28 02:00 之后：又跑了一次\n\n- 1080p 92 秒。\n'
  const missing = checkTemplate(appended)
  assert.ok(
    missing.some((item) => /参考文献之后还有节/.test(item)),
    missing.join('|'),
  )
  assert.ok(
    missing.some((item) => /节标题带日期/.test(item)),
    missing.join('|'),
  )
  assert.deepEqual(sectionsAfterReferences(appended), ['2026-11-28 02:00 之后：又跑了一次'])
  assert.deepEqual(sectionsAfterReferences(body()), [])
})

test('目录入库：任何一份不过闸门就整目录不搬', async () => {
  forgetReads()
  const { root, library, dir } = await seed()
  const rule = await readRule(library)
  const source = await material(root, 'batch-bad', {
    '报告.md': body(),
    '日志.md': '# 今天的记录\n\n太短。\n',
  })
  await assert.rejects(
    () => ingestSource(library, { expert: 'demo', source, gate: { ruleReadId: rule.id, review: REVIEW } }),
    /这个目录里有 1 份资料没过闸门/,
  )
  const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'))
  assert.equal(manifest.topics[0].files.length, 0)
  assert.ok((await collectDocs(source)).length === 2, '被拦下时整个目录还在原处')
})

test('目录入库：全部合格才搬，并记下每份的摘要', async () => {
  forgetReads()
  const { root, library } = await seed()
  const rule = await readRule(library)
  const source = await material(root, 'batch-good', { '报告.md': body(), '另一份.md': body() })
  const result = await ingestSource(library, {
    expert: 'demo',
    source,
    gate: { ruleReadId: rule.id, review: REVIEW },
  })
  assert.equal(result.integrity, true)
  const moved = await collectDocs(result.absolute)
  assert.equal(moved.length, 2)
})

test('入库后手工改动被标记为 changed，库外新写的文件标记为 untracked', async () => {
  forgetReads()
  const { root, library, dir } = await seed()
  const rule = await readRule(library)
  const source = await material(root, 'single', { '报告.md': body() })
  const result = await ingestSource(library, {
    expert: 'demo',
    source: join(source, '报告.md'),
    gate: { ruleReadId: rule.id, review: REVIEW },
  })
  const placed = result.absolute
  const baseline = await scanIntegrity(root, { baseline: true })
  assert.equal(baseline.scanned, 1)
  assert.equal(baseline.flagged.length, 0, JSON.stringify(baseline.flagged))
  assert.equal(baseline.baseline, 0, '入库时已经记过摘要，扫描不必再记基线')

  await writeFile(placed, body() + '\n## 2026-11-28 追加\n\n- 塞进去的一行。\n', 'utf8')
  await writeFile(join(dir, 'references', '直接塞进来的.md'), body(), 'utf8')
  const after = await scanIntegrity(root)
  assert.equal(after.changed, 1)
  assert.equal(after.untracked, 1)
  const changed = after.flagged.find((item) => item.status === 'changed')
  assert.match(changed.missing.join('|'), /参考文献之后还有节|节标题带日期/)
  const untracked = after.flagged.find((item) => item.status === 'untracked')
  assert.match(untracked.rel, /直接塞进来的\.md$/)
})

test('老库首次启用：没记录的文件记成基线，不报警；之后改动才报', async () => {
  const { root, dir } = await seed()
  const doc = join(dir, 'references', '史前资料.md')
  await writeFile(doc, body(), 'utf8')
  const first = await scanIntegrity(root, { baseline: true })
  assert.equal(first.scanned, 1)
  assert.equal(first.baseline, 1)
  assert.equal(first.flagged.length, 0)
  await writeFile(doc, body() + '\n## 2026-11-28 补一段\n\n- 又跑了一次。\n', 'utf8')
  const second = await scanIntegrity(root)
  assert.equal(second.changed, 1)
})

test('摘要函数稳定：同一正文同一 hash', () => {
  assert.equal(sha256(body()), sha256(body()))
  assert.notEqual(sha256(body()), sha256(body() + '\n'))
})

test('入库标准路径仍是可读的', async () => {
  assert.match(RULE_REL, /kb-content-admission-standard\.md$/)
  const { library } = await seed()
  const rule = await readRule(library)
  assert.ok(rule.text.includes('入库标准'))
})
