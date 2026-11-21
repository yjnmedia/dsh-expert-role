// 回话护栏：把「必须按格式回」从提示词里搬进代码。
// 判定只看结构（三段、标记、建议清单），不看内容质量；不合格由调用方决定重发纠正。
// 参考：OpenAI Agents SDK 的 output guardrail——输出不合格就拦截，而不是在提示词里反复叮嘱。

export const THREE_LINES = ['结论：', '证据：', '待办：']

/**
 * 校验一条大类会话回话。
 * @param {string} text 助手这一轮的完整正文
 * @param {{need?: boolean}} [options] 是否需要建议清单
 * @returns {{ok: boolean, problems: string[], repaired?: boolean}}
 */
export function validateReply(text, options = {}) {
  const value = String(text ?? '')
  const problems = []
  if (!value.trim()) return { ok: false, problems: ['empty'] }

  for (const label of THREE_LINES) {
    if (!value.includes(label)) problems.push('missing-' + label.replace('：', ''))
  }

  const marked = /【(要你看|不用你看)/.test(value)
  if (!marked) problems.push('missing-marker')

  const need = options.need === true
  const looksNeed = /【要你看/.test(value)
  if ((need || looksNeed) && !/建议[:：]/.test(value)) problems.push('missing-advice')

  return { ok: problems.length === 0, problems }
}

/** 给会话的纠正语：只要求重写格式，不重复内容。 */
export function repairPrompt(problems) {
  const list = problems
    .map((code) => {
      if (code === 'missing-marker') return '缺【要你看·…】或【不用你看】标记'
      if (code === 'missing-advice') return '标了【要你看】但没有 `建议：` 清单'
      if (code === 'empty') return '正文是空的'
      return '缺「' + code.replace('missing-', '') + '：」这一行'
    })
    .join('；')
  return '上一条回话格式不合格：' + list + '。只重写这三行（结论/证据/待办），不要重复正文、不要解释。'
}
