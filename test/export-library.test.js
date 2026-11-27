// 导出/留镜像：真库不动，副本可校验
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const SCRIPT = path.resolve(import.meta.dirname, '..', 'scripts', 'export-library.mjs')
const TMP = path.join(os.tmpdir(), 'dsh-expert-role-export-test')

function run(args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })
  if (result.status !== 0) {
    const error = new Error(result.stderr || result.stdout)
    error.stdout = result.stdout
    error.status = result.status
    throw error
  }
  return result.stdout
}

function makeLibrary(root) {
  fs.rmSync(TMP, { recursive: true, force: true })
  fs.mkdirSync(root, { recursive: true })
  fs.mkdirSync(path.join(root, 'demo', 'references'), { recursive: true })
  fs.writeFileSync(path.join(root, 'demo', 'SKILL.md'), '# demo\n')
  fs.writeFileSync(path.join(root, 'demo', 'references', 'a.md'), 'a\n')
  fs.writeFileSync(path.join(root, 'demo', 'manifest.json'), JSON.stringify({ name: '演示', titles: { 'a.md': '甲' }, summaries: { 'a.md': '概要' } }))
  fs.mkdirSync(path.join(root, '.cache'), { recursive: true })
  fs.writeFileSync(path.join(root, '.cache', 'noise.bin'), 'x')
}

test('导出写 manifest，跳过 .cache，verify 通过', () => {
  const lib = path.join(TMP, 'lib')
  const out = path.join(TMP, 'out')
  makeLibrary(lib)
  const result = JSON.parse(run(['--root', lib, '--out', out]))
  assert.equal(result.fileCount, 3)
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'export-manifest.json'), 'utf8'))
  assert.equal(manifest.fileCount, 3)
  assert.equal(manifest.hashAlgo, 'sha256')
  assert.ok(!Object.keys(manifest.files).some((rel) => rel.includes('.cache')))
  assert.equal(manifest.experts.demo.titles, 1)
  const verified = JSON.parse(run(['--out', out, '--verify']))
  assert.equal(verified.ok, true)
  assert.equal(verified.missing, 0)
})

test('副本被改后 verify 报 changed', () => {
  const lib = path.join(TMP, 'lib2')
  const out = path.join(TMP, 'out2')
  makeLibrary(lib)
  run(['--root', lib, '--out', out])
  fs.writeFileSync(path.join(out, 'demo', 'references', 'a.md'), 'a changed\n')
  const result = spawnSync(process.execPath, [SCRIPT, '--out', out, '--verify'], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  const verified = JSON.parse(result.stdout)
  assert.equal(verified.ok, false)
  assert.deepEqual(verified.detail.changed, ['demo/references/a.md'])
})

test('--exclude 跳过指定目录并记进 manifest', () => {
  const lib = path.join(TMP, 'lib4')
  const out = path.join(TMP, 'out4')
  makeLibrary(lib)
  fs.mkdirSync(path.join(lib, 'models'), { recursive: true })
  fs.writeFileSync(path.join(lib, 'models', 'big.bin'), Buffer.alloc(1024))
  const result = JSON.parse(run(['--root', lib, '--out', out, '--exclude', 'models']))
  assert.equal(result.fileCount, 3)
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'export-manifest.json'), 'utf8'))
  assert.deepEqual(manifest.excluded, ['models'])
  assert.equal(fs.existsSync(path.join(out, 'models')), false)
  assert.equal(JSON.parse(run(['--out', out, '--verify'])).ok, true)
})

test('目标非空且没 --force 时拒绝覆盖', () => {
  const lib = path.join(TMP, 'lib3')
  const out = path.join(TMP, 'out3')
  makeLibrary(lib)
  run(['--root', lib, '--out', out])
  assert.throws(() => run(['--root', lib, '--out', out]), /--force/)
  const forced = JSON.parse(run(['--root', lib, '--out', out, '--force']))
  assert.equal(forced.ok, true)
})
