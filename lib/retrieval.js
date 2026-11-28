// 资料级检索：先按大类收窄候选（软过滤，允许并列），再在候选里按特征坐标精排。
// 大类判断错了也能靠「并列多个大类」兜住；仍不中时可关掉过滤退回全库。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { createEmbedder, modelPaths, cosine } from './embed.js'

// 2026-11-29：一份资料只建一个向量（标题+摘要+前 1200 字）会让写在文档后半段的内容
// 完全检索不到——模型上限 512 token，正好 1200 个汉字，长文后面全被截掉。
// 现改为按段切块、各自建向量，检索取块内最高分；文档级字段不变，排序仍按文档。
const CACHE_VERSION = 3
const BODY_CHARS = 1200
const CHUNK_CHARS = 600
const CHUNK_OVERLAP = 150
const MAX_CHUNKS = 24
const MAX_BODY_CHARS = 20000

function readBody(abs) {
  try {
    const st = fs.statSync(abs)
    const read = (p) => fs.readFileSync(p, 'utf8').slice(0, MAX_BODY_CHARS)
    if (st.isFile()) return read(abs)
    for (const name of ['README.md', 'index.md']) {
      const p = path.join(abs, name)
      if (fs.existsSync(p)) return read(p)
    }
  } catch {}
  return ''
}

// 第一块永远与旧版一致（标题+摘要+正文前 1200 字），保证短资料分数不变；
// 后面按 600 字切、150 字重叠，每块都带标题，避免脱离上下文。
export function chunksOf(title, summary, body) {
  const head = `${title}。${summary}。${body.slice(0, BODY_CHARS)}`
  const out = [head]
  if (body.length <= BODY_CHARS) return out
  const rest = body.slice(BODY_CHARS)
  if (rest.trim().length < 80) return out
  const step = CHUNK_CHARS - CHUNK_OVERLAP
  for (let at = 0; at < rest.length && out.length < MAX_CHUNKS; at += step) {
    const piece = rest.slice(at, at + CHUNK_CHARS).trim()
    if (piece.length >= 80) out.push(`${title}。${piece}`)
  }
  return out
}

export function docsOf(library, experts) {
  const out = []
  for (const e of experts) {
    const titles = e.titles || {}
    const sums = e.summaries || {}
    for (const rawRel of Object.keys(titles)) {
      let rel = rawRel
      let abs = path.join(library.expertDir(e.id), rawRel)
      // 目录式资料（整份搬进来的文件夹）指向里面的 README.md，
      // 否则工具返回的路径打不开。
      try {
        const st = fs.statSync(abs)
        if (st.isDirectory()) {
          const readme = path.join(abs, 'README.md')
          if (fs.existsSync(readme)) {
            abs = readme
            rel = `${rawRel.replace(/\\/g, '/')}/README.md`
          }
        }
      } catch {
        /* 路径读不到就按原样登记，检索阶段仍会用到标题与摘要 */
      }
      const title = titles[rawRel] || rel
      const summary = sums[rawRel] || ''
      const chunks = chunksOf(title, summary, readBody(abs))
      out.push({
        expert: e.id,
        level1: e.level1 || '',
        level2: e.level2 || '',
        rel,
        title,
        summary,
        text: chunks[0],
        chunks,
      })
    }
  }
  return out
}

// 判别「该不该硬选」：最高分太低，或前两名几乎同分。
// 这两种情况下不要假装确定——并列列出，或直接说「可能没有」。
export function confidenceOf(ranked, { low = 0.5, gap = 0.01 } = {}) {
  const first = ranked?.[0]
  const second = ranked?.[1]
  if (!first) return { lowConfidence: true, close: false, top1: 0, top2: null }
  return {
    lowConfidence: first.score < low,
    close: Boolean(second) && first.score - second.score < gap,
    top1: first.score,
    top2: second ? second.score : null,
  }
}

// 没有本地模型时的兜底：字符二元组重合度（中文不分词），分数落在 0–1。
function bigrams(text) {
  const t = String(text || '').replace(/[\s\p{P}\p{S}]/gu, '')
  const out = new Set()
  for (let i = 0; i < t.length - 1; i += 1) out.add(t.slice(i, i + 2))
  return out
}

function lexicalScore(question, text) {
  const a = bigrams(question)
  const b = bigrams(text)
  if (!a.size || !b.size) return 0
  let hit = 0
  for (const g of a) if (b.has(g)) hit += 1
  return hit / a.size
}

export async function createRetriever({ library, experts, cachePath, baseDir }) {
  const docs = docsOf(library, experts)
  let embedder = null
  try {
    embedder = await createEmbedder(modelPaths(baseDir || undefined))
  } catch {
    embedder = null // 模型缺失：退化成关键词检索，不影响工具可用
  }
  // 块级向量：单位是「块」，排序时按文档取块内最高分。
  const units = []
  docs.forEach((d, i) => d.chunks.forEach((text) => units.push({ doc: i, text })))
  // 缓存按「每份资料一个条目」存，资料没改就复用它的块向量。
  // 这样入库一份新资料只嵌入这一份，不用把 1600 多块全部重算（冷启动约 60 秒）。
  const keys = docs.map((d) => `${d.expert}|${d.rel}`)
  const hashes = docs.map((d) => crypto.createHash('sha256').update(d.chunks.join('\u0000')).digest('hex').slice(0, 16))
  let entries = {}
  if (cachePath && fs.existsSync(cachePath)) {
    try {
      const c = JSON.parse(fs.readFileSync(cachePath, 'utf8'))
      if (c.v === CACHE_VERSION && c.entries && typeof c.entries === 'object') entries = c.entries
    } catch {}
  }
  let vecs = null
  if (embedder) {
    const stale = []
    docs.forEach((d, i) => {
      const hit = entries[keys[i]]
      if (!hit || hit.h !== hashes[i] || !Array.isArray(hit.vecs) || hit.vecs.length !== d.chunks.length) stale.push(i)
    })
    if (stale.length) {
      const flat = []
      for (const i of stale) docs[i].chunks.forEach((text) => flat.push(text))
      const fresh = await embedder.embed(flat)
      let at = 0
      for (const i of stale) {
        const n = docs[i].chunks.length
        entries[keys[i]] = { h: hashes[i], vecs: fresh.slice(at, at + n).map((v) => Array.from(v)) }
        at += n
      }
    }
    // 清理已被删除资料留下的条目，避免缓存无限增长。
    const live = new Set(keys)
    for (const k of Object.keys(entries)) if (!live.has(k)) delete entries[k]
    if (cachePath) {
      try {
        fs.mkdirSync(path.dirname(cachePath), { recursive: true })
        fs.writeFileSync(cachePath, JSON.stringify({ v: CACHE_VERSION, entries }))
      } catch {}
    }
    vecs = []
    docs.forEach((d, i) => {
      for (const v of entries[keys[i]].vecs) vecs.push(Float32Array.from(v))
    })
  }
  // 把块分数折回文档分数（取最大），再按文档排序。
  function docScores(unitScores) {
    const best = new Array(docs.length).fill(-Infinity)
    unitScores.forEach((s, i) => {
      const d = units[i].doc
      if (s > best[d]) best[d] = s
    })
    return best.map((s) => (s === -Infinity ? 0 : s))
  }
  const groupOf = (i) => docs[i].level1 || '未分组'

  // 软过滤：先算各大类最高分，保留与最高分相差 < margin 的大类（至少 2 个、至多 3 个）。
  function pickGroups(scores, margin) {
    const best = new Map()
    scores.forEach((s, i) => {
      const g = groupOf(i)
      if (!best.has(g) || s > best.get(g).s) best.set(g, { s, i })
    })
    const ranked = [...best.entries()].sort((a, b) => b[1].s - a[1].s)
    const top = ranked[0]?.[1].s ?? 0
    const keep = ranked.filter(([, v], idx) => idx < 2 || v.s >= top - margin).slice(0, 3).map(([g]) => g)
    return { keep, ranked: ranked.map(([g, v]) => ({ group: g, score: v.s })) }
  }

  async function retrieve(question, { k = 3, margin = 0.05, useGroups = true, onlyExperts = null } = {}) {
    let scores
    if (embedder && vecs) {
      const [q] = await embedder.embed([question])
      scores = docScores(vecs.map((v) => cosine(q, v)))
    } else {
      scores = docScores(units.map((u) => lexicalScore(question, u.text)))
    }
    const groups = pickGroups(scores, margin)
    const allowed = useGroups ? new Set(groups.keep) : null
    const expertSet = onlyExperts ? new Set(onlyExperts) : null
    // 限定专家时先按专家过滤再排序取前 k，避免「先取全库前 N 再过滤」漏掉排在 N 之后的该专家资料。
    const ranked = docs
      .map((d, i) => ({
        expert: d.expert,
        level1: d.level1,
        level2: d.level2,
        rel: d.rel,
        title: d.title,
        summary: d.summary,
        text: d.text,
        score: scores[i],
      }))
      .filter((d) => !expertSet || expertSet.has(d.expert))
      .filter((d) => !allowed || allowed.has(d.level1 || '未分组'))
      .sort((a, b) => b.score - a.score)
    return { top: ranked.slice(0, k), all: ranked, groups, mode: embedder && vecs ? 'vector' : 'lexical', ...confidenceOf(ranked) }
  }

  return {
    retrieve,
    docs,
    mode: embedder ? 'vector' : 'lexical',
    groups: [...new Set(docs.map((d) => d.level1 || '未分组'))],
  }
}
