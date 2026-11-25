// p_ans 第 1 步（B 阶段）：把「这一轮到底有没有可比对的证据」存下来。
// 存的四件：原问、当轮命中的候选（含分）、答复正文、答复里引用的路径。
// 只写库根的 .trace/pans/，不写用户目录，不外发。
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const PANS_DIR = join('.trace', 'pans')
const ANSWER_MAX = 20000
const HITS_MAX = 12

/** 从答复正文里挑出被引用的路径（绝对路径或 references/… 形式）。 */
export function citationsOf(text) {
  const found = new Set()
  const str = String(text ?? '')
  const abs = /[A-Za-z]:[\\/][^\s"'`）)，。；]+?\.md/g
  const rel = /(?:^|[\s(（「])(references\/[^\s"'`）)，。；]+?\.md)/g
  for (const m of str.matchAll(abs)) if (m[0]) found.add(m[0].replace(/\\/g, '/'))
  for (const m of str.matchAll(rel)) if (m[1]) found.add(m[1])
  return [...found].slice(0, 20)
}

function samePlace(a, b) {
  const x = String(a ?? '').replace(/\\/g, '/').toLowerCase()
  const y = String(b ?? '').replace(/\\/g, '/').toLowerCase()
  if (!x || !y) return false
  return x === y || x.endsWith(y.replace(/^.*?references\//, 'references/')) || y.endsWith(x.replace(/^.*?references\//, 'references/'))
}

export function createPansArchive({ root, config = { enabled: true } }) {
  const on = () => config.enabled !== false
  const pending = new Map()

  const bucket = (sessionId) => {
    const id = String(sessionId ?? '')
    if (!id) return null
    if (!pending.has(id)) pending.set(id, { q: '', pct: null, hits: [], texts: [] })
    return pending.get(id)
  }

  return {
    get enabled() {
      return on()
    },
    /** 检索命中时调用：记下这一轮的原问、匹配度、候选。 */
    noteRetrieval(sessionId, { q, pct, hits } = {}) {
      if (!on()) return
      const b = bucket(sessionId)
      if (!b) return
      if (q) b.q = String(q)
      if (typeof pct === 'number' && Number.isFinite(pct)) b.pct = pct
      if (Array.isArray(hits) && hits.length) {
        b.hits = hits.slice(0, HITS_MAX).map((h) => ({
          expert: String(h?.expert ?? ''),
          title: String(h?.title ?? h?.name ?? ''),
          file: String(h?.file ?? h?.rel ?? h?.path ?? (Array.isArray(h?.files) ? h.files[0] : '') ?? ''),
          score: typeof h?.score === 'number' ? Number(h.score.toFixed(4)) : null,
        }))
      }
    },
    /** 每轮助手正文；一轮可能多段，拼起来。 */
    noteText(sessionId, text) {
      if (!on()) return
      const b = bucket(sessionId)
      if (!b || !text) return
      b.texts.push(String(text))
    },
    /** 轮末落盘；没有检索记录就不写（只关心「查过库并作答」的轮次）。 */
    async flush(sessionId, { ts = Date.now() } = {}) {
      if (!on()) return null
      const id = String(sessionId ?? '')
      const b = pending.get(id)
      if (!b) return null
      pending.delete(id)
      if (!b.q || b.hits.length === 0) return null
      const answer = b.texts.join('\n\n').trim()
      if (!answer) return null
      const citations = citationsOf(answer)
      const reads = citations.filter((c) => b.hits.some((h) => samePlace(c, h.file)))
      const record = {
        session: id,
        ts: new Date(ts).toISOString(),
        q: b.q,
        matchPct: b.pct,
        hitCount: b.hits.length,
        hits: b.hits,
        answer: answer.length > ANSWER_MAX ? answer.slice(0, ANSWER_MAX) + '\n…（截断）' : answer,
        citations,
        reads,
        archiveOk: reads.length > 0,
      }
      try {
        const dir = join(root, PANS_DIR)
        await mkdir(dir, { recursive: true })
        const name = `${id.replace(/[^A-Za-z0-9_-]+/g, '_')}-${ts}.json`
        await writeFile(join(dir, name), JSON.stringify(record, null, 2), 'utf8')
        return { file: join(PANS_DIR, name), archiveOk: record.archiveOk }
      } catch {
        return null
      }
    },
    /** 测试与面板用：看还有哪些会话挂着没落盘。 */
    size() {
      return pending.size
    },
  }
}

/** 挂到宿主事件：记正文、轮末落盘。 */
export function watchPansArchive(ctx, { root, archive }) {
  if (!archive?.enabled) return () => {}
  const offEvent = ctx.on('session/event', (session, event) => {
    try {
      if (event?.type !== 'assistant/message') return
      const sessionId = String(session?.header?.id ?? session?.id ?? '')
      const message = event?.data?.message ?? event?.data
      const content = Array.isArray(message?.content) ? message.content : []
      const text = content
        .filter((item) => item?.type === 'text')
        .map((item) => String(item.text ?? ''))
        .join('\n')
        .trim()
      if (text) archive.noteText(sessionId, text)
    } catch {
      // 存档失败不影响会话
    }
  })
  const offStop = ctx.on('agent/turn-stopping', ({ agent }) => {
    try {
      const sessionId = String(agent?.id ?? agent?.session?.id ?? '')
      archive.flush(sessionId).catch(() => {})
    } catch {
      // 同上
    }
  })
  return () => {
    offEvent?.()
    offStop?.()
  }
}
