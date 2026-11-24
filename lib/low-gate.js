// 低分（<60）续查必须由「宿主看到的用户原话」授权，而不是模型传个参数。
// 由 trigger 的 pre-step 钩子把每条用户消息喂进来；tools 的 gating 读这里。
// 只认「批准去查」的短句；问句（要不要/是否/需不需要/吗）不算授权。
// 反例：prompt 里写「要不要按调研流程去查或补资料」曾把 gate 解掉。
const ASK_RE = /(?:要不要|是否|需不需要|行不行|可不可以|吗[？?]?)\s*$/u
const CONSENT_RE = /^(?:好|行|可以|嗯|对|是的)?[，,。\s]{0,3}(?:去查|去补|补一下|补一份|可以查|查一下|按调研流程去?查|同意|继续查|查吧|要查)/u

const consentAt = new Map()
const TTL_MS = 15 * 60 * 1000

export function noteUserText(agentId, text) {
  const key = String(agentId ?? '')
  const s = String(text ?? '').trim()
  if (!s) return
  if (ASK_RE.test(s) || /[？?]\s*$/.test(s)) return
  if (!CONSENT_RE.test(s)) return
  consentAt.set(key, Date.now())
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
}
