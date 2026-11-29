// 低分（<60）续查必须由「宿主看到的用户原话」授权，而不是模型传个参数。
// 由 trigger 的 pre-step 钩子把每条用户消息喂进来；tools 的 gating 读这里。
// 只认「批准去查」的短句；问句（要不要/是否/需不需要/吗）不算授权。
// 反例：prompt 里写「要不要按调研流程去查或补资料」曾把 gate 解掉。
const ASK_RE = /(?:要不要|是否|需不需要|行不行|可不可以|吗[？?]?)\s*$/u
const CONSENT_RE = /^(?:好|行|可以|嗯|对|是的)?[，,。\s]{0,3}(?:去查|去补|补一下|补一份|可以查|查一下|按调研流程去?查|同意|继续查|查吧|要查)/u
// 光说「嗯／好／可以」也算点头：用户被拦下来之后最常见的回话就是这两个字。
const CONTINUE_RE = /^(?:嗯+|哦+|好|好的|行|可以|对|是的|没问题)$/u
const CONTINUE_VERB_RE = /^(?:好|行|可以|嗯|对|是的)?[，,。\s]{0,3}(?:继续|接着|就用|用这|用它们|按你说的做|往下做)/u
const DECLINE_RE = /^(?:好|行|可以)?[，,。\s]{0,3}(?:不用|不用了|算了|先不|不查|别查|不需要|不继续|到此为止)/u

const consentAt = new Map()
const TTL_MS = 15 * 60 * 1000
const declinedAt = new Map()

/** 用户原话是不是「同意继续」——查库闸门与调研闸门共用同一套判据。 */
export function isConsent(text) {
  const s = String(text ?? '').trim()
  if (!s || isDecline(s)) return false
  if (ASK_RE.test(s) || /[？?]\s*$/.test(s)) return false
  return CONSENT_RE.test(s) || CONTINUE_RE.test(s) || CONTINUE_VERB_RE.test(s)
}

/** 用户原话是不是「别查了/不用了」——闸门要放行，不能把会话卡死。 */
export function isDecline(text) {
  return DECLINE_RE.test(String(text ?? '').trim())
}

export function noteUserText(agentId, text) {
  const key = String(agentId ?? '')
  const s = String(text ?? '').trim()
  if (!s) return
  if (isDecline(s)) {
    declinedAt.set(key, Date.now())
    return
  }
  if (ASK_RE.test(s) || /[？?]\s*$/.test(s)) return
  if (!isConsent(s)) return
  consentAt.set(key, Date.now())
}

export function declinedRecently(agentId) {
  const key = String(agentId ?? '')
  const at = declinedAt.get(key)
  if (!at) return false
  if (Date.now() - at > TTL_MS) {
    declinedAt.delete(key)
    return false
  }
  return true
}

export function allowLow(agentId) {
  const key = String(agentId ?? '')
  const at = consentAt.get(key)
  if (!at) return false
  if (Date.now() - at > TTL_MS) {
    consentAt.delete(key)
    return false
  }
  return true
}

export function resetLowGate() {
  consentAt.clear()
  declinedAt.clear()
}
