// 会话级「调研过程」：登记 → 每查一段回填 → 下一步由已回填的内容推出来。
// 目的（用户 2026-11-29 定）：串行拦下派发之后，少做重复调研，并让后一步吃前一步的结论。
//
// 存在库根 `.trace/research/<会话>.json`，不碰资料目录，也不进三表。

import { mkdir, readFile, writeFile, readdir, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'

export const RESEARCH_DIR = '.trace/research'
export const NOTE_EFFECTS = ['cover', 'exclude', 'conflict', 'new']
/** 相似度到这个值就当作「库里已经有同一题」；低于它只提示不拦。 */
export const DUP_THRESHOLD = 0.7
/** 只允许这么多条建议，免得又变成一张待办清单。 */
export const MAX_SUGGESTIONS = 3

const STOP = new Set([
  '的', '了', '是', '在', '和', '与', '及', '或', '怎么', '如何', '什么', '为什么', '哪些', '我们', '你们', '这个', '那个', '一个', '可以', '需要', '问题', '资料', '调研', '专家', '专家库',
])

function dirOf(root) {
  return join(root, RESEARCH_DIR)
}

function fileOf(root, sessionId) {
  const safe = String(sessionId || '').replace(/[^\w.-]+/g, '_')
  return join(dirOf(root), `${safe || 'unknown'}.json`)
}

export function newId(prefix, n) {
  return `${prefix}${n}`
}

/** 中文按二元组、英文数字按词切；用于粗筛重复，不追求语义。 */
export function fingerprint(text) {
  const src = String(text || '').toLowerCase()
  const set = new Set()
  const words = src.match(/[a-z0-9][a-z0-9_+-]{1,}/g) || []
  for (const word of words) if (word.length > 1) set.add(word)
  const cjk = src.replace(/[^\u4e00-\u9fa5]+/g, ' ')
  for (const run of cjk.split(' ')) {
    if (!run) continue
    if (run.length === 1) continue
    for (let i = 0; i + 2 <= run.length; i += 1) {
      const gram = run.slice(i, i + 2)
      if (!STOP.has(gram)) set.add(gram)
    }
  }
  return set
}

export function similarity(a, b) {
  if (!a || !b || a.size === 0 || b.size === 0) return 0
  let hit = 0
  for (const token of a) if (b.has(token)) hit += 1
  return hit / (a.size + b.size - hit)
}

/** 短文本被长文本覆盖了多少：查「库里有没有同一题」用它，不受长文分母拖累。 */
export function containment(query, doc) {
  if (!query || !doc || query.size === 0 || doc.size === 0) return 0
  let hit = 0
  for (const token of query) if (doc.has(token)) hit += 1
  return hit / query.size
}

const cache = new Map()

async function walkDocs(dir, out) {
  let entries = []
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'references' || entry.name === '.trace') await walkDocs(full, out)
      continue
    }
    if (!entry.name.endsWith('.md')) continue
    if (['index.md', 'SKILL.md', 'README.md'].includes(entry.name)) continue
    out.push(full)
  }
}

/** 库里已有的资料：路径 + 标题 + 指纹。按 mtime 缓存，资料一变就重算那一份。 */
export async function libraryDocs(root) {
  const files = []
  let entries = []
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  // 与 library.scanDirs 同一套目录口径：顶层专家，或「NN-大类/专家」。
  // 非资料区（缓存、模型、隐藏区）和独立候选区不属于旧资料，不能参与查重或成为查重命中。
  const skip = new Set(['.trace', 'models', '.cache', '.experience-candidates'])
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || skip.has(entry.name)) continue
    if (/^\d{2}-/.test(entry.name)) {
      let children = []
      try {
        children = await readdir(join(root, entry.name), { withFileTypes: true })
      } catch {
        children = []
      }
      for (const child of children) {
        if (!child.isDirectory() || child.name.startsWith('.') || child.name === 'references' || skip.has(child.name)) continue
        await walkDocs(join(root, entry.name, child.name, 'references'), files)
      }
      continue
    }
    await walkDocs(join(root, entry.name, 'references'), files)
  }
  const docs = []
  for (const file of files) {
    let info
    try {
      info = await stat(file)
    } catch {
      continue
    }
    const cached = cache.get(file)
    if (cached && cached.mtime === info.mtimeMs && cached.size === info.size) {
      docs.push(cached.entry)
      continue
    }
    let text = ''
    try {
      text = await readFile(file, 'utf8')
    } catch {
      continue
    }
    const title = (text.match(/^#\s+(.+)$/m) || [])[1] || file
    const entry = {
      path: file.split(sep).join('/'),
      rel: relative(root, file).split(sep).join('/'),
      title: title.trim(),
      fp: fingerprint(`${title}\n${text.slice(0, 3000)}`),
    }
    cache.set(file, { mtime: info.mtimeMs, size: info.size, entry })
    docs.push(entry)
  }
  return docs
}

/** 找出跟这段文字最像的库里资料。 */
export async function findSimilar(root, text, { limit = 5 } = {}) {
  const fp = fingerprint(text)
  if (fp.size === 0) return []
  const docs = await libraryDocs(root)
  const scored = docs
    .map((doc) => ({ path: doc.path, rel: doc.rel, title: doc.title, score: containment(fp, doc.fp) }))
    .filter((item) => item.score > 0.15)
    .sort((a, b) => b.score - a.score)
  return scored.slice(0, limit)
}

export async function loadPlan(root, sessionId) {
  if (!sessionId) return null
  try {
    const text = await readFile(fileOf(root, sessionId), 'utf8')
    return JSON.parse(text)
  } catch {
    return null
  }
}

export async function savePlan(root, plan) {
  await mkdir(dirOf(root), { recursive: true })
  plan.updatedAt = new Date().toISOString()
  await writeFile(fileOf(root, plan.sessionId), `${JSON.stringify(plan, null, 2)}\n`, 'utf8')
  return plan
}

export async function listPlans(root, { limit = 50 } = {}) {
  const dir = dirOf(root)
  let names = []
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const plans = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      plans.push(JSON.parse(await readFile(join(dir, name), 'utf8')))
    } catch {
      /* 坏文件跳过，不影响面板 */
    }
  }
  return plans
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    .slice(0, limit)
}

export function normalizeQuestions(input) {
  const list = Array.isArray(input) ? input : []
  return list
    .map((item) => (typeof item === 'string' ? { text: item } : item || {}))
    .map((item, index) => ({
      id: `q${index + 1}`,
      text: String(item.text || item.question || '').trim(),
      required: item.required !== false,
    }))
    .filter((item) => item.text.length > 0)
}

export async function createResearchPlan(root, { sessionId, goal, questions, angles, increment }) {
  const text = String(goal || '').trim()
  if (!text) throw new Error('调研目标不能为空：写一句要回答的问题')
  const dupes = (await findSimilar(root, [text, ...(questions || []).map((q) => q.text)].join('\n'))).filter(
    (item) => item.score >= DUP_THRESHOLD,
  )
  if (dupes.length > 0 && !String(increment || '').trim()) {
    throw new Error(
      [
        '这个题库里已经有很接近的资料，先别重复调研：',
        ...dupes.map((item) => `- ${item.rel}（相似度 ${item.score.toFixed(2)}）`),
        '读过之后如果确实要补新版/推翻它，再调 research_plan，并把 increment 写成一句「在它基础上新增什么」；否则直接引用已有资料。',
      ].join('\n'),
    )
  }
  const plan = {
    id: `rp-${Date.now().toString(36)}`,
    sessionId,
    goal: text,
    increment: String(increment || '').trim(),
    questions: normalizeQuestions(questions),
    angles: (Array.isArray(angles) ? angles : []).map((a) => String(a).trim()).filter(Boolean),
    notes: [],
    status: 'open',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  await savePlan(root, plan)
  return { plan, dupes }
}

/** 哪些必答点已被覆盖：一条笔记可以标 covers，也可以在 effect=cover 时按文本相似自动认领。 */
export function coverage(plan) {
  const covered = new Map()
  const notes = plan?.notes || []
  for (const note of notes) {
    const covers = Array.isArray(note.covers) ? note.covers : []
    for (const id of covers) covered.set(id, note.id)
  }
  for (const q of plan?.questions || []) {
    if (covered.has(q.id)) continue
    const qfp = fingerprint(q.text)
    for (const note of notes) {
      if (Array.isArray(note.covers) && note.covers.length > 0) continue
      if (note.effect !== 'cover' && note.effect !== 'new') continue
      if (similarity(qfp, fingerprint(note.conclusion)) >= 0.35) {
        covered.set(q.id, note.id)
        break
      }
    }
  }
  return covered
}

/** 下一步建议：未覆盖的必答点 → 冲突 → 排除清单。最多三条。 */
export function nextSteps(plan) {
  const covered = coverage(plan)
  const questions = plan?.questions || []
  const uncovered = questions.filter((q) => !covered.has(q.id))
  const requiredLeft = uncovered.filter((q) => q.required !== false)
  const conflicts = (plan?.notes || []).filter((n) => n.effect === 'conflict')
  const excluded = [...new Set([...(plan?.angles || []).filter((a) => /别查|不查|排除/.test(a)), ...(plan?.notes || []).filter((n) => n.effect === 'exclude').map((n) => n.conclusion)])]
  const suggestions = []
  for (const q of requiredLeft.slice(0, MAX_SUGGESTIONS)) {
    suggestions.push(`查：${q.text}`)
  }
  if (suggestions.length < MAX_SUGGESTIONS) {
    for (const item of conflicts.slice(0, MAX_SUGGESTIONS - suggestions.length)) {
      suggestions.push(`先钉死冲突：${item.conclusion}`)
    }
  }
  return {
    covered: [...covered.keys()],
    uncovered: uncovered.map((q) => ({ id: q.id, text: q.text, required: q.required !== false })),
    requiredLeft: requiredLeft.map((q) => q.text),
    conflicts: conflicts.map((n) => n.conclusion),
    excluded,
    suggestions,
    done: requiredLeft.length === 0 && questions.length > 0,
  }
}

export async function addNote(root, sessionId, note) {
  const plan = await loadPlan(root, sessionId)
  if (!plan) throw new Error('还没登记调研：先调 research_plan 写清目标和必答点，再回填结论')
  if (plan.status !== 'open') throw new Error('这次调研已经结案了：要接着查就重新 research_plan')
  const conclusion = String(note?.conclusion || '').trim()
  const source = String(note?.source || '').trim()
  if (!conclusion) throw new Error('结论不能为空：写一句话，别只写「查了」')
  if (!source) throw new Error('来源不能为空：库内文件（可带行号）、链接或「作者+年份」三选一')
  const effect = NOTE_EFFECTS.includes(note?.effect) ? note.effect : 'new'
  const valid = new Set((plan.questions || []).map((q) => q.id))
  const covers = (Array.isArray(note?.covers) ? note.covers : []).filter((id) => valid.has(id))
  const entry = {
    id: `n${(plan.notes || []).length + 1}`,
    at: new Date().toISOString(),
    conclusion,
    source,
    effect,
    covers,
  }
  plan.notes.push(entry)
  await savePlan(root, plan)
  return { plan, note: entry, next: nextSteps(plan) }
}

export async function closePlan(root, sessionId, { path: ingestedPath } = {}) {
  const plan = await loadPlan(root, sessionId)
  if (!plan) return null
  plan.status = 'closed'
  plan.closedAt = new Date().toISOString()
  plan.ingestedPath = ingestedPath || plan.ingestedPath || ''
  await savePlan(root, plan)
  return plan
}

/** 入库前对账：有在开的调研就必须覆盖必答点；没登记就查库内是否重复。 */
export async function checkBeforeIngest(root, sessionId, { title, summary, increment }) {
  const plan = await loadPlan(root, sessionId)
  if (plan && plan.status === 'open') {
    const next = nextSteps(plan)
    if ((plan.notes || []).length === 0) {
      throw new Error(
        `入库被拦下：这个会话有在开的调研「${plan.goal}」，但一条结论都没回填。先调 research_note 回填（结论 + 来源），再入库。`,
      )
    }
    if (next.requiredLeft.length > 0) {
      throw new Error(
        [`入库被拦下：调研「${plan.goal}」还有 ${next.requiredLeft.length} 个必答点没覆盖：`, ...next.requiredLeft.map((q) => `- ${q}`), '把这几条查完、用 research_note 回填，再入库。'].join('\n'),
      )
    }
    return { plan, ready: true }
  }
  const text = [title, summary, increment].filter(Boolean).join('\n')
  if (!text.trim()) return { plan: null, ready: true }
  const dupes = (await findSimilar(root, text)).filter((item) => item.score >= DUP_THRESHOLD)
  if (dupes.length > 0 && !String(increment || '').trim()) {
    throw new Error(
      [
        '入库被拦下：库里已经有很接近的资料，别存第二份平行的：',
        ...dupes.map((item) => `- ${item.rel}（相似度 ${item.score.toFixed(2)}）`),
        '确实要补新版或推翻它，就在 expert_ingest 里加 increment 写一句「在它基础上新增什么」；否则引用已有资料。',
      ].join('\n'),
    )
  }
  return { plan: null, ready: true, dupes }
}
