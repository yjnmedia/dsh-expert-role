// 低分（<60）续查必须由「宿主看到的用户原话」授权，而不是模型传个参数。
// 由 trigger 的 pre-step 钩子把每条用户消息喂进来；tools 的 gating 读这里。
const CONSENT_RE = /(?:去查|去补|补一下|补一份|可以查|查一下|按调研流程|同意|行[，,]\s*查|要查|继续查|查吧)/

const consentAt = new Map()
const TTL_MS = 15 * 60 * 1000

export function noteUserText(agentId, text) {
  const key = String(agentId ?? '')
  const s = String(text ?? '')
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
