import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, stat, writeFile, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { ExpertLibrary } from '../lib/library.js'
import { ingestSource } from '../lib/ingest.js'
import {
  RULE_REL,
  checkGate,
  checkSources,
  checkStructure,
  checkTemplate,
  checkUsage,
  forgetReads,
  readRule,
  referenceEntries,
} from '../lib/rule-gate.js'

const GOOD_BODY = [
  '# 入库标准（测试用）',
  '',
  '这份标准用来说明什么样的资料可以入库：首段要讲清用途、对象、内容和依据，至少四十个字。',
  '',
  '## 参考文献',
  '',
  '[1] 测试',
  '',
].join('\n')

const GOOD_DOC = [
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
  '## 参考文献',
  '',
'[1] demo/references/index.md:1 — 自查记录 2026-11-27',
  '',
].join('\n')

const REVIEW = '这份资料补了负面词权重与顺序，依据是自查记录，可复用到写提示词时，不必再翻旧稿重来一遍。'

async function seed() {
  const root = await mkdtemp(join(tmpdir(), 'expert-rule-'))
  const library = new ExpertLibrary(root)
  const dir = join(root, 'demo')
  await mkdir(join(dir, 'references'), { recursive: true })
  await writeFile(
    join(dir, 'manifest.json'),
    JSON.stringify({ id: 'demo', title: '演示', topics: [{ id: 'prompt', title: '写提示词', files: [] }] }),
    'utf8',
  )
  await writeFile(join(dir, 'SKILL.md'), '---\nname: expert-demo\n---\n\n正文\n', 'utf8')
  await writeFile(join(dir, 'references', 'index.md'), '# 索引\n\n## 写提示词\n\n| 资料 | 路径 | 一句话 |\n|---|---|---|\n', 'utf8')
  const ruleDir = join(root, '08-专业技术', 'expert-library', 'references')
  await mkdir(ruleDir, { recursive: true })
  await writeFile(join(ruleDir, 'kb-content-admission-standard.md'), GOOD_BODY, 'utf8')
  return { root, library, dir, ruleDir }
}

async function material(root, name, body = GOOD_DOC) {
  const file = join(root, '材料', name, '报告.md')
  await mkdir(join(root, '材料', name), { recursive: true })
  await writeFile(file, body, 'utf8')
  return file
}

test('首段要有「什么时候用」，只写需要时不算', () => {
  const noUse = GOOD_DOC.replace(/什么时候用：[^\n]*/, '')
  assert.match(checkTemplate(noUse).join('|'), /缺「什么时候用/)
  const tooShort = GOOD_DOC.replace(/什么时候用：[^\n]*/, '什么时候用：需要时')
  assert.match(checkTemplate(tooShort).join('|'), /「什么时候用」后面太短/)
  assert.deepEqual(checkUsage(GOOD_DOC), [])
  assert.deepEqual(checkTemplate(GOOD_DOC), [])
})

test('结构检查：首段够长且有参考文献才通过', () => {
  assert.deepEqual(checkStructure(GOOD_DOC), { ok: true, missing: [] })
  const short = checkStructure('# 标题\n\n太短。\n\n## 参考文献\n\n[1] x\n')
  assert.equal(short.ok, false)
  assert.match(short.missing.join('|'), /首段/)
  const noSource = checkStructure('# 标题\n\n' + '正文'.repeat(30) + '\n')
  assert.equal(noSource.ok, false)
  assert.match(noSource.missing.join('|'), /参考文献/)
})

test('读标准拿到凭据，凭据能通过闸门', async () => {
  forgetReads()
  const { library } = await seed()
  const rule = await readRule(library)
  assert.match(rule.version, /^kb-admission@[0-9a-f]{8}$/)
  assert.ok(rule.text.includes('入库标准'))
  const gate = await checkGate(library, { ruleReadId: rule.id, review: REVIEW }, GOOD_DOC)
  assert.equal(gate.ok, true, gate.missing.join('|'))
})

test('没读标准就入库被拦下，文件不搬走', async () => {
  forgetReads()
  const { root, library } = await seed()
  const file = await material(root, 'a')
  await assert.rejects(
    () => ingestSource(library, { expert: 'demo', source: file, gate: { review: REVIEW } }),
    /还没读入库标准/,
  )
  assert.ok(await stat(file), '被拦下时原文还在')
})

test('审查理由太短被拦下', async () => {
  forgetReads()
  const { root, library } = await seed()
  const rule = await readRule(library)
  const file = await material(root, 'b')
  await assert.rejects(
    () => ingestSource(library, { expert: 'demo', source: file, gate: { ruleReadId: rule.id, review: '太短' } }),
    /审查理由太短/,
  )
})

test('标准换版后旧凭据失效，重新读才放行', async () => {
  forgetReads()
  const { root, library, ruleDir } = await seed()
  const rule = await readRule(library)
  const file = await material(root, 'c')
  const absolute = join(ruleDir, 'kb-content-admission-standard.md')
  await rename(absolute, absolute + '.old')
  await writeFile(absolute, GOOD_BODY + '\n补一句：换版测试。\n', 'utf8')
  await assert.rejects(
    () => ingestSource(library, { expert: 'demo', source: file, gate: { ruleReadId: rule.id, review: REVIEW } }),
    /换版/,
  )
  const again = await readRule(library)
  const result = await ingestSource(library, {
    expert: 'demo',
    source: file,
    gate: { ruleReadId: again.id, review: REVIEW },
  })
  assert.equal(result.expert, 'demo')
})

test('正文结构不达标被拦下，不写 manifest', async () => {
  forgetReads()
  const { root, library, dir } = await seed()
  const rule = await readRule(library)
  const file = await material(root, 'd', '# 只有标题\n\n太短。\n')
  await assert.rejects(
    () => ingestSource(library, { expert: 'demo', source: file, gate: { ruleReadId: rule.id, review: REVIEW } }),
    /首段/,
  )
  const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'))
  assert.equal(manifest.topics[0].files.length, 0)
})

test('放行后 manifest.reviews 记下规则版本与审查理由', async () => {
  forgetReads()
  const { root, library, dir } = await seed()
  const rule = await readRule(library)
  const file = await material(root, 'e')
  const result = await ingestSource(library, {
    expert: 'demo',
    source: file,
    gate: { ruleReadId: rule.id, review: REVIEW },
  })
  const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'))
  const review = manifest.reviews[result.path]
  assert.ok(review, 'reviews 里有这一条')
  assert.equal(review.rule, rule.version)
  assert.match(review.note, /负面词/)
  assert.ok(manifest.titles[result.path])
})

test('标准文件缺失时拒绝入库', async () => {
  forgetReads()
  const { root, library } = await seed()
  await rename(join(root, RULE_REL), join(root, 'missing.md'))
  await assert.rejects(() => readRule(library), /读不到入库标准/)
})

const BODY = (refs) =>
  ['# 标题', '', '这段首段说明用途、对象、内容和依据，长度够四十个字，可以直接过结构检查这一关。', '', '## 参考文献', '', refs, ''].join('\n')

test('来源检查：库内路径能解析就算可定位', async () => {
  const { root } = await seed()
  const missing = await checkSources(BODY('- demo/references/index.md:3 — 索引表'), { root })
  assert.deepEqual(missing, [])
})

test('来源检查：库内路径不存在被拦下', async () => {
  const { root } = await seed()
  const missing = await checkSources(BODY('- demo/references/nope.md:1 — 不存在的文件'), { root })
  assert.equal(missing.length, 1)
  assert.match(missing[0], /文件不存在/)
})

test('来源检查：行号超出文件长度被拦下', async () => {
  const { root } = await seed()
  const missing = await checkSources(BODY('- demo/references/index.md:999 — 行号太远'), { root })
  assert.equal(missing.length, 1)
  assert.match(missing[0], /行号超出/)
})

test('来源检查：只有原文链接也算可定位', async () => {
  const { root } = await seed()
  const missing = await checkSources(
    BODY('- [1] W3C. WCAG 2.5.8. 2023-10-05. https://www.w3.org/TR/WCAG22/'),
    { root },
  )
  assert.deepEqual(missing, [])
})

test('来源检查：只写「待核」被拦下', async () => {
  const { root } = await seed()
  const missing = await checkSources(BODY('- [1] 华为开发者联盟（待核：原文没有可定位来源）'), { root })
  assert.equal(missing.length, 1)
  assert.match(missing[0], /待核|缺口/)
})

test('来源检查：作者与年份的书目可过', async () => {
  const { root } = await seed()
  const missing = await checkSources(BODY('1. 张三. 书名. 某出版社, 2019.'), { root })
  assert.deepEqual(missing, [])
})

test('参考文献条目按列表项切分，续行并到上一条', () => {
  const entries = referenceEntries(
    ['## 参考文献', '', '- [1] 甲', '  续行内容', '- [2] 乙', '1. 丙', ''].join('\n'),
  )
  assert.equal(entries.length, 3)
  assert.match(entries[0], /续行内容/)
})

test('引用指向不存在的库内文件时，入库被拦且原文不搬走', async () => {
  forgetReads()
  const { root, library } = await seed()
  const rule = await readRule(library)
  const file = await material(root, 'f', BODY('- demo/references/ghost.md:2 — 没有这份文件'))
  await assert.rejects(
    () => ingestSource(library, { expert: 'demo', source: file, gate: { ruleReadId: rule.id, review: REVIEW } }),
    /文件不存在/,
  )
  assert.ok(await stat(file), '被拦下时原文还在')
})

test('模板检查：正文留着勾选清单算项目痕迹，只换节标题不够', () => {
  const doc = GOOD_DOC.replace('- 负面词放最后，权重 1.2。', '- [x] 负面词放最后，权重 1.2。')
  assert.equal(checkTemplate(GOOD_DOC).length, 0, '没有痕迹时放行')
  assert.ok(checkTemplate(doc).some((m) => /项目痕迹（勾选清单）/.test(m)))
})

test('模板检查：账本类说法被拦下', () => {
  const doc = GOOD_DOC.replace('- 负面词放最后，权重 1.2。', '- 负面词放最后，这是进度账本里记下的结论。')
  assert.ok(checkTemplate(doc).some((m) => /项目痕迹（账本类说法）/.test(m)))
})

test('模板检查：进度状态表被拦下', () => {
  const doc = GOOD_DOC.replace('- 负面词放最后，权重 1.2。', '| done | 负面词放最后 |')
  assert.ok(checkTemplate(doc).some((m) => /项目痕迹（进度状态表）/.test(m)))
})

test('模板检查：工作日志时间戳被拦下', () => {
  const doc = GOOD_DOC.replace('- 负面词放最后，权重 1.2。', '- 负面词放最后，权重 1.2（2026-11-27T06:45:14.737Z 记录）。')
  assert.ok(checkTemplate(doc).some((m) => /项目痕迹（工作日志时间戳）/.test(m)))
})

test('模板检查：代码块里的勾选清单是示例，不算项目痕迹', () => {
  const doc = GOOD_DOC.replace(
    '- 模板：`<正向词>，<负面词>，权重 1.2`。',
    ['```markdown', '- [ ] <任务一>', '- [x] <任务二>', '```'].join('\n'),
  )
  assert.equal(checkTemplate(doc).length, 0)
})
