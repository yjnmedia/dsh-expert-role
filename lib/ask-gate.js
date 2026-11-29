// 查库低于 80 分：模型照样可以说话（不动正常交互），但必须在同一轮里把
// 「匹配度 NN/100、找到哪几条、要不要继续」补上——由 turn-stopping 检查，缺了就用
// followup 让它补一段，最多补一次，补完仍没写也只记账、不再纠缠。
//
// 为什么不在 pre-step 拦：2026-11-29 实测会把整步否决，模型一个字都发不出来，
// 用户看到的是一轮空白；用户当天明确否决了这种做法（「该输出的还是要输出」）。
import { userMessage } from './session.js'

const PENDING_TTL_MS = 15 * 60 * 1000
const pending = new Map()
const followups = new Map()

export function noteAskPending(agentId, info = {}) {
  const key = String(agentId ?? '')
  if (!key) return
  pending.set(key, {
    at: Date.now(),
    pct: typeof info.pct === 'number' ? info.pct : null,
    query: String(info.query ?? '').slice(0, 120),
    tips: Array.isArray(info.tips) ? info.tips.slice(0, 5).map((tip) => String(tip)) : [],
  })
  followups.delete(key)
}

export function askPendingOf(agentId) {
  const key = String(agentId ?? '')
  const entry = pending.get(key)
  if (!entry) return null
  if (Date.now() - entry.at > PENDING_TTL_MS) {
    pending.delete(key)
    return null
  }
  return { ...entry }
}

export function clearAskPending(agentId) {
  const key = String(agentId ?? '')
  pending.delete(key)
  followups.delete(key)
}

/** 测试用：清空全部记录。 */
export function resetAskGate() {
  pending.clear()
  followups.clear()
}

/** 这一轮有没有把「匹配度 + 要不要继续」说出来。 */
export function reportsLowScore(text) {
  const value = String(text ?? '')
  const hasScore = /匹配度\s*\d+\s*\/\s*100/.test(value)
  const asks = /(?:要不要|是否|需不需要|要我|可以继续|同意)/.test(value)
  return hasScore && asks
}

/** 补一段话的指令：只补报告，不重写正文。 */
export function reportPrompt(entry) {
  const pct = entry?.pct === null || entry?.pct === undefined ? '未评估' : `${entry.pct}/100`
  const tips = entry?.tips?.length ? `候选：${entry.tips.join('；')}。` : ''
  return (
    `刚才查库的匹配度只有 ${pct}（低于 80）。你要先向用户报告并征求同意，再谈内容。` +
    `请只补一句：「匹配度 ${pct}，${tips}要不要我按这几条继续？」不要重复已经写过的正文，也不要再查一遍。`
  )
}

function textOfAssistant(data) {
  const content = data?.message?.content ?? data?.content ?? []
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text')
    .map((block) => String(block.text ?? ''))
    .join('\n')
    .trim()
}

/**
 * 挂在 turn-stopping 上：这一轮查过低分、却没报告，就让它补一段。
 * 每轮最多补一次；补完仍不写，只保留记录，不反复追问。
 */
export function watchAskReports(ctx) {
  if (typeof ctx?.on !== 'function') return () => {}
  const texts = new Map()

  const offEvent = ctx.on('session/event', (session, event) => {
    try {
      if (event?.type !== 'assistant/message') return
      const sessionId = String(session?.header?.id ?? session?.id ?? '')
      if (!sessionId) return
      const text = textOfAssistant(event.data)
      if (text) texts.set(sessionId, text)
    } catch {
      // 记不上不影响会话
    }
  })

  const offStop = ctx.on('agent/turn-stopping', async ({ agent } = {}) => {
    try {
      const sessionId = String(agent?.session?.id ?? agent?.id ?? '')
      if (!sessionId) return
      const entry = askPendingOf(sessionId)
      if (!entry) return
      const text = texts.get(sessionId) ?? ''
      if (reportsLowScore(text)) {
        clearAskPending(sessionId)
        return
      }
      const used = followups.get(sessionId) ?? 0
      if (used >= 1) return
      followups.set(sessionId, used + 1)
      if (typeof agent?.followup === 'function') {
        await agent.followup(userMessage(reportPrompt(entry)))
      }
    } catch {
      // 补报告失败不影响会话本身
    }
  })

  return () => {
    offEvent?.()
    offStop?.()
    texts.clear()
  }
}
