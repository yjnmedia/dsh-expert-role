// 专家库导出/留镜像：把整库打成一份可校验的离线副本（不改库、不删库）。
// 用法：
//   node scripts/export-library.mjs --out E:/backup/AIExperts-20261127
//   node scripts/export-library.mjs --out <dir> --verify        # 只核对已有副本
//   node scripts/export-library.mjs --out <dir> --force         # 目标非空时覆盖包内同名文件
// 口径：
//   - 默认从 DSH_EXPERT_ROOT 取库根，没有就退回 ~/AIExperts
//   - 跳过 .cache / node_modules / .tmp / .git
//   - 目标根写 export-manifest.json：导出时间、库根、文件数、总字节、逐文件 sha256、各专家标题
//   - --verify 重算副本里的 sha256 与 manifest 比对，报缺文件/改文件/多文件
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'

const SKIP_DIRS = new Set(['.cache', 'node_modules', '.tmp', '.git'])
const MANIFEST = 'export-manifest.json'

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`)
  if (i === -1) return fallback
  const next = process.argv[i + 1]
  return next && !next.startsWith('--') ? next : true
}

function resolveRoot() {
  const explicit = arg('root')
  if (typeof explicit === 'string') return { root: path.resolve(explicit), source: 'arg' }
  if (process.env.DSH_EXPERT_ROOT) return { root: path.resolve(process.env.DSH_EXPERT_ROOT), source: 'DSH_EXPERT_ROOT' }
  return { root: path.join(os.homedir(), 'AIExperts'), source: 'home-fallback' }
}

function excludes() {
  const list = []
  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] === '--exclude' && process.argv[i + 1]) list.push(process.argv[i + 1])
  }
  return list
}

let EXCLUDED = []

function walk(root, dir = root, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && (SKIP_DIRS.has(entry.name) || EXCLUDED.includes(path.relative(root, path.join(dir, entry.name)).replace(/\\/g, '/')))) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(root, full, acc)
    else if (entry.isFile()) acc.push(path.relative(root, full).replace(/\\/g, '/'))
  }
  return acc.sort()
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function expertTitles(root) {
  const titles = {}
  // 专家根可能是库根下一级（guide），也可能是两级（08-专业技术/expert-library）
  const manifestPaths = []
  for (const first of fs.readdirSync(root, { withFileTypes: true })) {
    if (!first.isDirectory() || SKIP_DIRS.has(first.name)) continue
    const firstDir = path.join(root, first.name)
    if (fs.existsSync(path.join(firstDir, 'manifest.json'))) manifestPaths.push(path.join(firstDir, 'manifest.json'))
    for (const second of fs.readdirSync(firstDir, { withFileTypes: true })) {
      if (!second.isDirectory() || SKIP_DIRS.has(second.name)) continue
      const secondDir = path.join(firstDir, second.name)
      if (fs.existsSync(path.join(secondDir, 'manifest.json'))) manifestPaths.push(path.join(secondDir, 'manifest.json'))
    }
  }
  for (const manifestPath of manifestPaths) {
    const key = path.relative(root, path.dirname(manifestPath)).replace(/\\/g, '/')
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
      titles[key] = {
        name: manifest.name || manifest.id || key,
        titles: manifest.titles ? Object.keys(manifest.titles).length : 0,
        summaries: manifest.summaries ? Object.keys(manifest.summaries).length : 0,
      }
    } catch (error) {
      titles[key] = { name: key, error: String(error.message || error) }
    }
  }
  return titles
}

function verify(outDir) {
  const manifestPath = path.join(outDir, MANIFEST)
  if (!fs.existsSync(manifestPath)) throw new Error(`副本里没有 ${MANIFEST}：${outDir}`)
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  const missing = []
  const changed = []
  for (const [rel, rec] of Object.entries(manifest.files)) {
    const full = path.join(outDir, rel)
    if (!fs.existsSync(full)) { missing.push(rel); continue }
    if (sha256(full) !== rec.sha256) changed.push(rel)
  }
  const expected = new Set([...Object.keys(manifest.files), MANIFEST])
  const extra = walk(outDir).filter((rel) => !expected.has(rel))
  const result = { files: Object.keys(manifest.files).length, missing: missing.length, changed: changed.length, extra: extra.length }
  console.log(JSON.stringify({ ...result, ok: !missing.length && !changed.length, detail: { missing, changed, extra } }, null, 1))
  return !missing.length && !changed.length
}

function exportTo(source, outDir, force, rootSource) {
  if (!fs.existsSync(source)) throw new Error(`库根不存在：${source}`)
  if (rootSource === 'home-fallback') {
    console.error(`[warn] 没有 DSH_EXPERT_ROOT，退回 ${source}；如果这不是你要导出的库，请加 --root <库根>`)
  }
  if (fs.existsSync(outDir) && fs.readdirSync(outDir).length && !force) {
    throw new Error(`目标已存在且非空，加 --force 才覆盖：${outDir}`)
  }
  const rels = walk(source)
  const files = {}
  let bytes = 0
  for (const rel of rels) {
    const from = path.join(source, rel)
    const to = path.join(outDir, rel)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(from, to)
    const size = fs.statSync(to).size
    bytes += size
    files[rel] = { size, sha256: sha256(to) }
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8'))
  const manifest = {
    exportedAt: new Date().toISOString(),
    excluded: EXCLUDED,
    exportedBy: `dsh-expert-role ${pkg.version}`,
    source,
    rootSource,
    platform: process.platform,
    fileCount: rels.length,
    totalBytes: bytes,
    hashAlgo: 'sha256',
    experts: expertTitles(source),
    files,
  }
  fs.writeFileSync(path.join(outDir, MANIFEST), JSON.stringify(manifest, null, 1) + '\n')
  console.log(JSON.stringify({ ok: true, out: outDir, fileCount: rels.length, totalBytes: bytes, experts: Object.keys(manifest.experts).length }, null, 1))
  return true
}

const out = arg('out')
if (typeof out !== 'string') {
  console.error('缺 --out <目录>；用法见文件头注释')
  process.exit(2)
}
const outDir = path.resolve(out)
if (arg('verify')) {
  process.exit(verify(outDir) ? 0 : 1)
}
EXCLUDED = excludes()
const resolved = resolveRoot()
exportTo(resolved.root, outDir, arg('force') === true, resolved.source)
