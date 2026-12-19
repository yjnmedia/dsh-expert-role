/**
 * 判断用户这句话是不是「同意」——用模型／向量,不用关键词表（2026-11-30 用户定）。
 *
 * 触发范围很窄：只有专家库刚给出「要不要新建一个专家」的建议、模型随后真的去建时，
 * 才需要判一次。所以这里花一次极小调用是值得的，宁可准，不要堆正则。
 */

const SYSTEM = [
  '你在判断用户上一句话的意思。背景：助手刚问用户「要不要新建一个专家，把这份资料放进去」。',
  '只回一行，三种之一：',
  '同意 —— 用户表示可以建、选定了某个方案、说「行/可以/建吧/就这个/2/选B」之类',
  '拒绝 —— 用户表示不建、先不建、不要、取消',
  '其他 —— 用户在提问、改话题、谈别的事',
].join('\n')

const EXAMPLES = {
  agree: [
    '可以',
    '行，建吧',
    '建 web-stack-recon',
    '选第二个',
    '就用这个方案',
    '同意新建一个专家',
    '没问题，按你说的来',
    '那就建一个吧',
    'ok',
    'yes, go ahead',
  ],
  deny: ['不要建', '先不建了', '不用了', '算了，别建', '取消', 'no'],
}

function normalize(text) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 模型判：返回 agree / deny / other；失败抛错。 */
export async function judgeByModel(llm, text, { timeoutMs = 8000 } = {}) {
  const source = normalize(text)
  if (!source) return 'other'
  if (!llm || typeof llm.prepareCall !== 'function') throw new Error('宿主没有模型通道')
  const { pickRoutes } = await import('./cot-translate.js')
  const routes = await pickRoutes(llm)
  if (!routes.length) throw new Error('宿主没有可用模型')
  const messages = [{ role: 'user', content: [{ type: 'text', text: source }] }]
  for (const route of routes.slice(0, 2)) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const prepared = await llm.prepareCall(
        { provider: route.provider, model: route.model, reasoningEffort: 'off', maxTokens: 24 },
        controller.signal,
      )
      let out = ''
      for await (const chunk of prepared.stream({ ...prepared.config, system: SYSTEM, messages, signal: controller.signal })) {
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') out += chunk.text
        if (chunk?.type === 'finish' && chunk.reason?.kind && chunk.reason.kind !== 'stop') break
      }
      const reply = out.trim()
      if (/同意|同意建|可以|建吧|是/.test(reply) && !/不同意|拒绝/.test(reply)) return 'agree'
      if (/拒绝|不要|别建|取消/.test(reply)) return 'deny'
      if (/其他|不相关|提问/.test(reply)) return 'other'
      return 'other'
    } catch (error) {
      if (controller.signal.aborted) continue
    } finally {
      clearTimeout(timer)
    }
  }
  throw new Error('模型没给出可用判断')
}

function cosine(a, b) {
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  if (!na || !nb) return 0
  return dot / Math.sqrt(na * nb)
}

/** 向量判：模型通道不可用时退回本地嵌入，拿示例句比相似度。 */
export async function judgeByEmbedding(embed, text) {
  const source = normalize(text)
  if (!source) return 'other'
  if (!embed || typeof embed.embed !== 'function') throw new Error('没有可用的向量模型')
  const [target] = await embed.embed([source])
  const scored = []
  for (const [label, items] of Object.entries(EXAMPLES)) {
    for (const item of items) {
      const [vector] = await embed.embed([item])
      scored.push({ label, score: cosine(target, vector) })
    }
  }
  scored.sort((a, b) => b.score - a.score)
  const best = scored[0]
  const agreeBest = scored.filter((row) => row.label === 'agree')[0]?.score ?? 0
  const denyBest = scored.filter((row) => row.label === 'deny')[0]?.score ?? 0
  // 只认「最像同意」，而且要和拒绝拉开距离；否则交回模型或按其他处理。
  if (agreeBest >= 0.82 && agreeBest - denyBest >= 0.02) return 'agree'
  if (denyBest >= 0.82 && denyBest - agreeBest >= 0.02) return 'deny'
  return best?.score >= 0.9 ? (best.label === 'agree' ? 'agree' : best.label === 'deny' ? 'deny' : 'other') : 'other'
}

/** 先模型、后向量；都不可用时返回 undefined（调用方按「没同意」处理）。 */
export async function judgeConsent(text, { llm, embed } = {}) {
  try {
    return await judgeByModel(llm, text)
  } catch {
    try {
      return await judgeByEmbedding(embed, text)
    } catch {
      return undefined
    }
  }
}
