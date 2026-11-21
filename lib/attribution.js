const MENTION_MIN = 2

function norm(value) {
  return String(value ?? '').toLowerCase()
}

function countIn(haystack, needle) {
  if (!needle) return 0
  let count = 0
  let from = 0
  for (;;) {
    const at = haystack.indexOf(needle, from)
    if (at < 0) return count
    count += 1
    from = at + needle.length
  }
}

/**
 * 从会话自己的回话里猜它想把资料归给谁。
 * 不额外问模型、不默认第一个专家：只在它明确提到某一位时给建议，
 * 说不清就返回空，让面板写「要你判断」。
 */
export function guessExpert(text, experts = []) {
  const value = norm(text)
  if (!value.trim()) return { expert: '', reason: '会话没说自己写了什么，需要你判断', confident: false }

  const scores = []
  for (const expert of experts) {
    const id = String(expert?.id ?? '')
    if (!id) continue
    const title = String(expert?.title ?? '')
    const names = [id, title, title.replace(/专家$/, '')].filter((name) => norm(name).length >= MENTION_MIN)
    let score = 0
    for (const name of names) score += countIn(value, norm(name))
    if (score > 0) scores.push({ id, score })
  }

  if (scores.length === 0) return { expert: '', reason: '会话里没提该归哪个专家，需要你判断', confident: false }
  scores.sort((a, b) => b.score - a.score)
  const [first, second] = scores
  if (scores.length === 1) return { expert: first.id, reason: '会话里提到了它', confident: true }
  if (first.score >= second.score * 2) return { expert: first.id, reason: '会话里主要提到它', confident: true }
  return { expert: '', reason: '会话提到好几位，需要你判断', confident: false }
}
