// 显式验收入口的自测：只生成临时两级资料库，不读取真实资料库。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const script = path.join(repo, 'test', 'consistency-real-library.acceptance.mjs')
const taxonomy = JSON.parse(fs.readFileSync(path.join(repo, 'taxonomy.json'), 'utf8'))
const groups = taxonomy.groups.map((group) => group.title)

function fixture(t, { complete = true } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'expert-acceptance-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const root = path.join(base, 'library')
  fs.mkdirSync(root)
  groups.forEach((group, index) => fs.mkdirSync(path.join(root, `${String(index + 1).padStart(2, '0')}-${group}`)))
  const expert = path.join(root, `${String(1).padStart(2, '0')}-${groups[0]}`, 'sample-expert')
  const refs = path.join(expert, 'references')
  fs.mkdirSync(path.join(refs, 'topic'), { recursive: true })
  fs.writeFileSync(path.join(expert, 'SKILL.md'), '# 样本专家\n\n1 位专家。\n', 'utf8')
  fs.writeFileSync(path.join(refs, 'guide.md'), '# 指南\n\n样本正文。\n', 'utf8')
  fs.writeFileSync(path.join(refs, 'topic', 'README.md'), '# 主题\n\n样本正文。\n', 'utf8')
  fs.writeFileSync(path.join(refs, 'index.md'), '# 资料索引\n\n- guide.md\n- topic/\n', 'utf8')
  const titles = {
    'references/guide.md': { title: '指南', summary: '样本' },
    'references/topic/README.md': { title: '主题', summary: '样本' },
  }
  fs.writeFileSync(path.join(expert, 'manifest.json'), JSON.stringify({
    id: 'sample-expert', titles: complete ? titles : { 'references/topic/README.md': titles['references/topic/README.md'] },
  }, null, 2), 'utf8')
  return { base, root, expert, refs, titles }
}

function run(root, env = process.env) {
  const result = spawnSync(process.execPath, [script, '--root', root], { encoding: 'utf8', env, timeout: 20000 })
  let report = null
  try { report = JSON.parse(result.stdout) } catch { /* asserted below */ }
  return { status: result.status, stderr: result.stderr, report }
}

test('独立验收入口：临时非空两级库的正反例', async (t) => {
  await t.test('完整登记通过，检查文件与带 README.md 的资料目录', (st) => {
    const f = fixture(st)
    const r = run(f.root)
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.report.accepted, true)
    assert.equal(r.report.expertsChecked, 1)
    assert.deepEqual(r.report.registration, {
      resourcesChecked: 2, titlesChecked: 2, missingManifest: [], missingIndex: [], missingFile: [],
    })
    assert.deepEqual(r.report.failures, [])
  })

  await t.test('漏登记 manifest.titles 被拒绝', (st) => {
    const f = fixture(st, { complete: false })
    const r = run(f.root)
    assert.equal(r.status, 1)
    assert.equal(r.report.accepted, false)
    assert.deepEqual(r.report.registration.missingManifest, ['sample-expert/guide.md'])
    assert.ok(r.report.failures.some((line) => line.includes('未登记到 manifest.titles')))
  })

  await t.test('漏登记 references/index.md 被拒绝', (st) => {
    const f = fixture(st)
    fs.writeFileSync(path.join(f.refs, 'index.md'), '# 资料索引\n\n- guide.md\n', 'utf8')
    const r = run(f.root)
    assert.equal(r.status, 1)
    assert.equal(r.report.accepted, false)
    assert.deepEqual(r.report.registration.missingIndex, ['sample-expert/topic/'])
    assert.ok(r.report.failures.some((line) => line.includes('未登记到 references/index.md')))
  })

  await t.test('manifest.titles 指向不存在实体被拒绝', (st) => {
    const f = fixture(st)
    const manifestPath = path.join(f.expert, 'manifest.json')
    fs.writeFileSync(manifestPath, JSON.stringify({
      id: 'sample-expert', titles: { ...f.titles, 'references/ghost.md': { title: '悬空' } },
    }, null, 2), 'utf8')
    const r = run(f.root)
    assert.equal(r.status, 1)
    assert.equal(r.report.accepted, false)
    assert.deepEqual(r.report.registration.missingFile, ['sample-expert/references/ghost.md'])
    assert.ok(r.report.failures.some((line) => line.includes('指向不存在的资料')))
  })

  await t.test('空库被拒绝，不因零资源而通过', (st) => {
    const f = fixture(st)
    fs.rmSync(path.join(f.root, '01-平台与运行', 'sample-expert'), { recursive: true, force: true })
    const r = run(f.root)
    assert.equal(r.status, 1)
    assert.equal(r.report.accepted, false)
    assert.equal(r.report.expertsChecked, 0)
    assert.equal(r.report.registration.resourcesChecked, 0)
    assert.ok(r.report.failures.some((line) => line.includes('拒绝空库通过')))
  })
})
