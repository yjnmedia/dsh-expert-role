import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { checkSources, checkStructure, checkTemplate } from './rule-gate.js'

/**
 * 入库完整性：资料搬进库时记下 sha256，之后任何时候都能回答两个问题——
 * 这份是不是绕过 expert_ingest 直接写进来的（untracked），
 * 这份是不是入库之后又被改过（changed）。
 *
 * 记录放库根 `.trace/integrity.json`，和运行痕迹同目录，不混进资料。
 * 第一次扫描时没有记录文件：把当前库当基线记下来，不报警（否则老库一上线全红）。
 */
export const INTEGRITY_REL = '.trace/integrity.json'
const CACHE_TTL_MS = 30 * 1000
const SKIP_DIRS = new Set(['.trace', '.git', 'node_modules', '.obsidian'])
// 只算「资料」：索引、技能说明、条目查询页与入库标准本身不是资料。
const SKIP_FILES = new Set(['index.md', 'skill.md', 'readme.md', 'queries.md', 'kb-content-admission-standard.md'])

const cache = new Map()

export function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

async function readState(root) {
  const text = await readFile(path.join(root, INTEGRITY_REL), 'utf8').catch(() => undefined)
  if (!text) return { files: {} }
  try {
    const parsed = JSON.parse(text)
    return { files: parsed?.files && typeof parsed.files === 'object' ? parsed.files : {} }
  } catch {
    return { files: {} }
  }
}

/** 记一批入库文件：entries = [{ rel, sha }]，rel 相对库根，用 `/`。 */
export async function rememberHashes(root, entries = []) {
  const state = await readState(root)
  const at = new Date().toISOString()
  for (const entry of entries) {
    if (!entry?.rel || !entry?.sha) continue
    state.files[entry.rel] = { sha: entry.sha, at }
  }
  const absolute = path.join(root, INTEGRITY_REL)
  await mkdir(path.dirname(absolute), { recursive: true })
  const tmp = `${absolute}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(state, null, 2), 'utf8')
  await rename(tmp, absolute)
  cache.delete(root)
  return Object.keys(state.files).length
}

/** 递归收集目录里的 .md（跳过隐藏目录），返回绝对路径。 */
export async function collectDocs(dir) {
  const out = []
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const absolute = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      out.push(...(await collectDocs(absolute)))
    } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
      out.push(absolute)
    }
  }
  return out
}

const relOf = (root, absolute) => path.relative(root, absolute).split(path.sep).join('/')

/** 全库扫描只认 `references/` 下的资料文件。 */
function isMaterial(rel) {
  const parts = rel.split('/')
  if (!parts.includes('references')) return false
  return !SKIP_FILES.has(parts[parts.length - 1].toLowerCase())
}

/** 单份资料的机器判定：模板、结构、来源；返回缺项。 */
export async function docProblems(text, { root, absolute } = {}) {
  const missing = [
    ...checkTemplate(text),
    ...checkStructure(text).missing,
    ...(await checkSources(text, { root, docDir: absolute ? path.dirname(absolute) : undefined })),
  ]
  return missing
}

/**
 * 全库扫描：逐份算 sha256，和记录比对；新出现的、改过的都带上机器判定结果。
 * options.baseline=true 时把没有记录的现行文件直接记为基线（首次启用用）。
 */
export async function scanIntegrity(root, options = {}) {
  const state = await readState(root)
  const known = Object.keys(state.files)
  const docs = (await collectDocs(root)).filter((absolute) => isMaterial(relOf(root, absolute)))
  const rows = []
  const pendingBaseline = []
  for (const absolute of docs) {
    const rel = relOf(root, absolute)
    const text = await readFile(absolute, 'utf8').catch(() => undefined)
    if (text === undefined) continue
    const sha = sha256(text)
    const record = state.files[rel]
    let status = 'ok'
    if (!record) status = 'untracked'
    else if (record.sha !== sha) status = 'changed'
    rows.push({ rel, status, sha, recordedAt: record?.at ?? null, absolute, text })
    if (!record) pendingBaseline.push({ rel, sha })
  }
  if (options.baseline && pendingBaseline.length > 0) {
    await rememberHashes(root, pendingBaseline)
    for (const row of rows) if (row.status === 'untracked') row.status = 'ok'
  }
  const flagged = []
  for (const row of rows) {
    if (row.status === 'ok') continue
    const missing = await docProblems(row.text, { root, absolute: row.absolute })
    flagged.push({ rel: row.rel, status: row.status, missing })
  }
  // 已登记但内容已经不合模板的（例如库外工具改了正文），也报出来。
  const invalid = []
  for (const row of rows) {
    if (row.status !== 'ok') continue
    const missing = await docProblems(row.text, { root, absolute: row.absolute })
    if (missing.length > 0) invalid.push({ rel: row.rel, status: 'invalid', missing })
  }
  const snapshot = {
    root,
    scannedAt: new Date().toISOString(),
    scanned: rows.length,
    tracked: known.length,
    baseline: pendingBaseline.length,
    changed: flagged.filter((item) => item.status === 'changed').length,
    untracked: flagged.filter((item) => item.status === 'untracked').length,
    invalid: invalid.length,
    flagged: [...flagged, ...invalid],
  }
  cache.set(root, { at: Date.now(), snapshot })
  return snapshot
}

/** 带缓存的全库扫描：面板与启动各调一次都不至于每回重算。 */
export async function scanCached(root) {
  const hit = cache.get(root)
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.snapshot
  return scanIntegrity(root)
}

export async function fileSha(absolute) {
  const text = await readFile(absolute, 'utf8').catch(() => undefined)
  return text === undefined ? undefined : { sha: sha256(text), bytes: text.length }
}

export async function isFile(absolute) {
  return (await stat(absolute).catch(() => undefined))?.isFile() ?? false
}
