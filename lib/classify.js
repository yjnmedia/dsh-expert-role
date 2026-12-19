import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

// 入库时由插件自己判断「这份资料归哪个专家」。
// 判断只用已有的检索器：把资料正文当问题，取最像的几位专家，看第一名与第二名的分差。
// 分差太小就承认判断不了，不猜。

export const DOC_LIMIT = 2000
// 两套判据来自实测（120 份真资料，2026-11-29）：
// 向量相似度：第一名领先 ≥0.05 时判对 92%–94%，领先不到 0.01 只剩 62%，所以只在明显领先时才算「判得出」。
// 关键词：分数整体偏低，用「领先幅度占第一名多少」看，避免长资料被误判成不知道。
export const PROFILES = {
  vector: { min: 0.55, margin: 0.05, ratio: 0 },
  lexical: { min: 0.15, margin: 0.02, ratio: 0.5 },
}
export const OVERRIDE_MIN = 10

const SKIP = new Set(['index.md', 'SKILL.md', 'README.md', 'queries.md'])

async function firstMarkdown(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      const found = await firstMarkdown(full)
      if (found) return found
    } else if (entry.isFile() && entry.name.endsWith('.md') && !SKIP.has(entry.name)) {
      return full
    }
  }
  return ''
}

// 读待入库资料的正文：文件直接读，目录取第一份 .md。
// limit 默认是判类用的 2000 字；闸门要判全文（参考文献在文末），传 { limit: 0 } 不截断。
export async function readSourceText(source, { limit = DOC_LIMIT } = {}) {
  const abs = String(source ?? '').trim()
  if (!abs) return ''
  const info = await stat(abs).catch(() => null)
  if (!info) return ''
  const file = info.isDirectory() ? await firstMarkdown(abs) : abs
  if (!file) return ''
  const text = await readFile(file, 'utf8').catch(() => '')
  return limit > 0 ? text.slice(0, limit) : text
}

// 把检索结果的逐条资料分数收成「每位专家一个最高分」。
export function aggregateExperts(top = []) {
  const best = new Map()
  for (const hit of top) {
    const id = String(hit?.expert ?? '').trim()
    if (!id) continue
    const score = Number(hit.score) || 0
    if (!best.has(id) || best.get(id) < score) best.set(id, score)
  }
  return [...best.entries()]
    .map(([expert, score]) => ({ expert, score }))
    .sort((a, b) => b.score - a.score)
}

// 判断这份资料像谁。confident=false 表示分差太小或分数太低，别硬猜。
// 长资料的词法分数天然偏低，所以看「第一名比第二名高出多少比例」，而不是死守一个绝对分。
export function judgeFrom(top, { mode = 'vector' } = {}) {
  const { min, margin, ratio } = PROFILES[mode] ?? PROFILES.vector
  const ranked = aggregateExperts(top)
  if (ranked.length === 0) return { expert: '', score: 0, margin: 0, confident: false, ranked: [] }
  const score = ranked[0].score
  const second = ranked.length > 1 ? ranked[1].score : 0
  const gap = score - second
  return { expert: ranked[0].expert, score, margin: gap, confident: score >= min && gap >= margin && (ratio === 0 || gap / score >= ratio), ranked }
}

const same = (a, b) => String(a ?? '').trim() === String(b ?? '').trim()

// 方案三：插件先判，显式指定的可以改，但改得写理由。
// 从资料正文里取标题与范围，用来在「判不出归属」时给出新建建议。
export function docFacts(text) {
  const src = String(text ?? '')
  const h1 = (/^#\s+(.+)$/m.exec(src)?.[1] ?? '').trim()
  const rest = src.replace(/^#\s+[^\n]*\n?/, '')
  const head = rest.split(/\n##\s/)[0] ?? ''
  const intro = head
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .find((part) => part && !part.startsWith('>') && !part.startsWith('#')) ?? ''
  return { title: h1.slice(0, 40), intro: intro.slice(0, 200) }
}

// 给「要新建的专家」起一个可用的 id：标题里有英文就用英文，没有就用日期占位（中文标题留着当显示名）。
export function suggestExpert(doc = {}) {
  const title = String(doc.title ?? '').trim()
  const ascii = (title.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((word) => word.length > 1).slice(0, 3)
  const today = new Date()
  const stamp = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`
  const intro = String(doc.intro ?? '').trim()
  const scope = (intro.split(/[。；;！!？?]/)[0] || intro).trim().slice(0, 60)
  return {
    id: ascii.length ? ascii.join('-') : `topic-${stamp}`,
    title: title || '（原标题为空，待你命名）',
    scope: scope || '（首段为空，待你说明范围）',
  }
}

export function decideExpert({ provided, verdict, override, doc } = {}) {
  const want = String(provided ?? '').trim()
  const judged = verdict && verdict.expert ? verdict : null
  if (!judged) {
    if (want) return { expert: want, judged: null, overridden: false }
    throw new Error('插件没有判断出该归哪位专家（检索结果为空）。请传 expert 指定，并在 review 里写清依据。')
  }
  if (!want) {
    if (judged.confident) return { expert: judged.expert, judged, overridden: false }
    // 判不出归属时不猜、也不自己建：把「最像的两位」和「建议新建什么」交回用户，等用户点头。
    const near = (judged.ranked ?? [])
      .slice(0, 2)
      .map((row) => `${row.expert}（相似度 ${Number(row.score).toFixed(2)}）`)
      .join('、')
    const pick = suggestExpert(doc)
    throw new Error(
      '插件按内容判断不了该归哪位专家：现有专家里最像的是 ' +
        (near || '（没有相近的）') +
        '，都够不上。要入库得你本人点头新建一个专家——建议 id「' +
        pick.id +
        '」、标题「' +
        pick.title +
        '」、范围「' +
        pick.scope +
        '」。把这段原样说给用户，等用户回「可以/新建」；同意后先调 expert_create，再调 expert_ingest（这次传 expert）。',
    )
  }
  if (same(want, judged.expert)) return { expert: want, judged, overridden: false }
  if (!judged.confident) return { expert: want, judged, overridden: true, reason: '' }
  const reason = String(override ?? '').trim()
  if (reason.length < OVERRIDE_MIN) {
    throw new Error(
      `插件按内容判断这份该归「${judged.expert}」（相似度 ${judged.score.toFixed(2)}，比第二名高 ${judged.margin.toFixed(2)}），你指定的是「${want}」。要改就传 override 写清为什么（至少 ${OVERRIDE_MIN} 个字）。`,
    )
  }
  return { expert: want, judged, overridden: true, reason }
}
