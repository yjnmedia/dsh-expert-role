#!/usr/bin/env node
// 资料库人工验收入口；不在 package.json 的 test/smoke 链中，不被任何产品测试导入。
// 必须由获授权的人显式运行：node test/consistency-real-library.acceptance.mjs --root <资料库绝对路径>
// 只读检查：结构/人数/引用/分类 + references 实体、manifest.titles、index.md 的双向登记。
// 专项自测只用临时夹具；本文件不会创建目录、写追踪或修改目标库。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
if (args.length !== 2 || args[0] !== '--root' || !path.isAbsolute(args[1])) {
  console.error('用法：node test/consistency-real-library.acceptance.mjs --root <资料库绝对路径>（无默认值）')
  process.exit(2)
}
const root = args[1]
if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
  console.error(`资料库根不存在或不是目录：${root}`)
  process.exit(2)
}

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const failures = []
const missingManifest = []
const missingIndex = []
const missingFile = []
let resourcesChecked = 0
let titlesChecked = 0

function resourcesOf(refDir) {
  const out = []
  for (const entry of fs.readdirSync(refDir, { withFileTypes: true })) {
    if (entry.name === 'index.md' || entry.name === 'queries.md') continue
    if (entry.isFile()) {
      if (entry.name.endsWith('.md')) out.push({ name: entry.name, file: path.join(refDir, entry.name) })
      continue
    }
    const readme = path.join(refDir, entry.name, 'README.md')
    if (fs.existsSync(readme)) out.push({ name: entry.name + '/', file: readme })
  }
  return out
}

const expertDirs = new Map()
for (const top of fs.readdirSync(root, { withFileTypes: true })) {
  if (!top.isDirectory()) continue
  if (top.name === 'expert-library') {
    expertDirs.set(top.name, path.join(root, top.name))
    continue
  }
  if (!/^\d{2}-/.test(top.name)) continue
  for (const child of fs.readdirSync(path.join(root, top.name), { withFileTypes: true })) {
    if (child.isDirectory()) expertDirs.set(child.name, path.join(root, top.name, child.name))
  }
}
const ids = [...expertDirs.keys()].sort()
if (ids.length === 0) failures.push('资料库没有可检查的专家，拒绝空库通过')

let statementsChecked = 0
let referencesChecked = 0
for (const id of ids) {
  const expertDir = expertDirs.get(id)
  const manifestPath = path.join(expertDir, 'manifest.json')
  let manifest = null
  if (!fs.existsSync(manifestPath)) failures.push(`${id}：读不到 manifest.json`)
  else {
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) }
    catch (error) { failures.push(`${id}：manifest.json 解析失败：${error.message}`) }
  }
  if (manifest && manifest.id && manifest.id !== id) failures.push(`${id}：manifest.id=${manifest.id}`)

  const refDir = path.join(expertDir, 'references')
  if (manifest && fs.existsSync(refDir) && fs.statSync(refDir).isDirectory()) {
    const titles = manifest.titles && typeof manifest.titles === 'object' && !Array.isArray(manifest.titles) ? manifest.titles : {}
    const indexPath = path.join(refDir, 'index.md')
    const index = fs.existsSync(indexPath) ? fs.readFileSync(indexPath, 'utf8') : ''
    for (const res of resourcesOf(refDir)) {
      resourcesChecked += 1
      const stem = res.name.replace(/\/$/, '')
      const key = 'references/' + stem
      const covered = Object.keys(titles).some((k) => k === key || k.startsWith(key + '/'))
      if (!covered) missingManifest.push(`${id}/${res.name}`)
      if (!index.includes(stem)) missingIndex.push(`${id}/${res.name}`)
    }
    // 反方向：manifest.titles 中指向 references/ 的路径必须在盘上有对应实体。
    for (const key of Object.keys(titles)) {
      if (!key.startsWith('references/')) continue
      titlesChecked += 1
      const abs = path.join(expertDir, key)
      if (fs.existsSync(abs)) continue
      const dir = path.dirname(abs)
      const base = path.basename(abs)
      const alt = fs.existsSync(dir)
        ? fs.readdirSync(dir).some((n) => n === base || n.replace(/\.[^.]+$/, '') === base)
        : false
      if (!alt) missingFile.push(`${id}/${key}`)
    }
  }

  const skillPath = path.join(expertDir, 'SKILL.md')
  if (!fs.existsSync(skillPath)) { failures.push(`${id}：没有 SKILL.md`); continue }
  const text = fs.readFileSync(skillPath, 'utf8')
  for (const match of text.matchAll(/(\d+)\s*位专家/g)) {
    statementsChecked += 1
    const claimed = Number(match[1])
    const expected = id === 'expert-library' ? ids.length - 1 : 1
    if (claimed !== expected) failures.push(`${id}：写「${claimed} 位专家」，实际 ${expected}`)
  }
  if (id === 'expert-library' && /\d+\s*(?:份资料|个文件)/.test(text)) failures.push(`${id}：写死了文件数，应让读者用 expert_status 查`)
  const references = new Set()
  for (const match of text.matchAll(/(?:references|references\/)[^\s`'")）\]]+\.(?:md|json)/g)) references.add(match[0].replace(/^\/+/, ''))
  for (const rel of references) {
    referencesChecked += 1
    if (!fs.existsSync(path.join(expertDir, rel))) failures.push(`${id}：引用不存在 ${rel}`)
  }
}

let rubricTitles = []
try {
  const taxo = JSON.parse(fs.readFileSync(path.join(repo, 'taxonomy.json'), 'utf8'))
  rubricTitles = (taxo.categories || taxo.groups || []).map((c) => c.title || c.name).filter(Boolean)
} catch (error) { failures.push(`taxonomy.json 读取失败：${error.message}`) }
if (rubricTitles.length !== 8) failures.push(`taxonomy 应为八类，实际 ${rubricTitles.length}`)
const diskTitles = fs.readdirSync(root, { withFileTypes: true })
  .filter((e) => e.isDirectory() && /^\d{2}-/.test(e.name))
  .map((e) => e.name.replace(/^\d{2}-/, ''))
if (JSON.stringify(diskTitles.slice().sort()) !== JSON.stringify(rubricTitles.slice().sort())) failures.push('磁盘大类目录与 taxonomy 不一一对应')

if (resourcesChecked > 0) {
  for (const item of missingManifest) failures.push(`资料未登记到 manifest.titles：${item}`)
  for (const item of missingIndex) failures.push(`资料未登记到 references/index.md：${item}`)
  for (const item of missingFile) failures.push(`manifest.titles 指向不存在的资料：${item}`)
}
const result = {
  mode: 'manual-library-acceptance', readOnly: true, root,
  expertsChecked: ids.length, statementsChecked, referencesChecked,
  registration: { resourcesChecked, titlesChecked, missingManifest, missingIndex, missingFile },
  failures, accepted: failures.length === 0,
}
console.log(JSON.stringify(result, null, 2))
process.exitCode = result.accepted ? 0 : 1
