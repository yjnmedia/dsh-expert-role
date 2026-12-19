/**
 * 新建专家的授权（2026-11-30 用户定）。
 *
 * 规则：插件不许自己建专家；判不出归属时把建议交回用户，用户本人同意后才能建。
 * 「同意」不再用关键词表猜：插件只记得「刚给过建议」和「用户随后说了什么」，
 * 到真要建的那一刻，把用户原话交给 `consent-judge`（模型优先、向量兜底）判一次——
 * 用户说「可以」「2」「选 B」「建吧」都算，说「不要」就不算。
 */

const CONSENT_TTL_MS = 30 * 60 * 1000
const RECENT_LIMIT = 6

// 用户自己写出来的建专家指令，本身就是授权（2026-12-08 修：先要建议再同意，
// 用户直接说「新建一个技能管理专家」时反而被拦）。出现否定词就不算。
// 2.5.1：闸门自己提示用户回「新建 web-stack-recon」，原正则却只认带「专家」两字的句子，
// 单给 id 时不认；补一条「新建 + 英文/连字符 id」的形态。
const ASK_RE = /(新建|创建|建一?个|开一?个|加一?个)[^。；\n]{0,14}专家|专家[^。；\n]{0,8}(新建|创建)|(新建|创建|加)\s*[a-z][a-z0-9-]{2,}/
const DENY_RE = /(先别|别建|别新建|不要建|不要新建|不用建|不用新建|暂不|先不建|先不新建|取消)/

const consents = new Map()
const offers = new Map()
const recent = new Map()

function keyOf(agentId) {
  return String(agentId ?? '').trim() || 'unknown'
}

function fresh(entry) {
  return entry && Date.now() - entry.at <= CONSENT_TTL_MS
}

/** 登记一条「刚给用户发过新建建议」。 */
export function noteCreateOffer(agentId, count = 5) {
  offers.set(keyOf(agentId), { at: Date.now(), count: Math.max(1, Number(count) || 5) })
}

/** 记用户原话，供之后判语义；只留最近几条。 */
export function noteUserMessage(agentId, text) {
  const key = keyOf(agentId)
  const src = String(text ?? '').trim()
  if (!src) return
  const list = recent.get(key) ?? []
  list.push({ text: src.slice(0, 500), at: Date.now() })
  while (list.length > RECENT_LIMIT) list.shift()
  recent.set(key, list)
}

export function createOfferOf(agentId) {
  const entry = offers.get(keyOf(agentId))
  return fresh(entry) ? entry : undefined
}

/** 这句话是不是用户本人在下「建一个专家」的指令。 */
export function explicitCreateIntent(text) {
  const src = String(text ?? '').trim()
  if (!src || src.length > 300) return false
  if (DENY_RE.test(src)) return false
  return ASK_RE.test(src)
}

export function createConsentOf(agentId) {
  const entry = consents.get(keyOf(agentId))
  if (!fresh(entry)) {
    if (entry) consents.delete(keyOf(agentId))
    return undefined
  }
  return entry
}

/**
 * 真要建专家时调用：有用过的授权直接用；否则拿「建议之后用户说的话」去判语义。
 * @param {string} agentId 会话 id
 * @param {(text: string) => Promise<'agree'|'deny'|'other'|undefined>} judge
 * @returns {Promise<'agree'|'deny'|'none'>}
 */
export async function takeCreateDecision(agentId, judge) {
  const key = keyOf(agentId)
  if (createConsentOf(key)) return 'agree'
  const explicit = (recent.get(key) ?? []).filter((row) => fresh(row)).reverse().find((row) => explicitCreateIntent(row.text))
  if (explicit) {
    consents.set(key, { at: Date.now(), how: 'explicit', text: explicit.text })
    return 'agree'
  }
  const offer = offers.get(key)
  if (!fresh(offer)) return 'none'
  const said = (recent.get(key) ?? []).filter((row) => row.at > offer.at).slice(-3)
  if (!said.length || typeof judge !== 'function') return 'none'
  for (const row of [...said].reverse().slice(0, 2)) {
    const verdict = await Promise.resolve(judge(row.text)).catch(() => undefined)
    if (verdict === 'agree') {
      consents.set(key, { at: Date.now(), how: 'semantic', text: row.text })
      offers.delete(key)
      return 'agree'
    }
    if (verdict === 'deny') {
      offers.delete(key)
      return 'deny'
    }
  }
  return 'none'
}

export function resetCreateGate() {
  consents.clear()
  offers.clear()
  recent.clear()
}

export const CREATE_CONSENT_TTL_MS = CONSENT_TTL_MS
