#!/usr/bin/env node
// 检查一轮会话是否按「先检索 → 读候选 → 有参考分」的顺序走完。
// 用法: node scripts/check-turn.mjs <session.jsonl> [--turn N] [--root <专家库根>]
import fs from 'node:fs'
import { decodeZstdFrames } from '../lib/session-log.js'
import { TIER_LOW, TIER_HIGH } from '../lib/tools.js'

async function readSession(path) {
  const buf = fs.readFileSync(path)
  return path.endsWith('.zstd') ? decodeZstdFrames(buf) : buf.toString('utf8')
}

const args = process.argv.slice(2)
const file = args.find((a) => !a.startsWith('--'))
if (!file) {
  console.error('用法: node scripts/check-turn.mjs <session.jsonl> [--turn N] [--root <专家库根>]')
  process.exit(2)
}
const turnArg = args.indexOf('--turn')
const rootArg = args.indexOf('--root')
const wantTurn = turnArg >= 0 ? Number(args[turnArg + 1]) : null
const libRoot = (rootArg >= 0 ? args[rootArg + 1] : process.env.DSH_EXPERT_ROOT || '').replace(/[\\/]+$/, '')

const rows = []
for (const line of (await readSession(file)).split('\n')) {
  const text = line.trim()
  if (!text) continue
  try {
    rows.push(JSON.parse(text))
  } catch {
    /* 忽略坏行 */
  }
}

const calls = rows.filter((r) => r.type === 'tool/call')
if (calls.length === 0) {
  console.error('✗ 这个会话里没有工具调用，无法检查')
  process.exit(1)
}
const turns = [...new Set(calls.map((r) => r.data?.turn).filter((n) => Number.isFinite(n)))].sort((a, b) => a - b)
const turn = wantTurn ?? turns[turns.length - 1]

const inTurn = rows.filter((r) => r.data?.turn === turn)
const ordered = inTurn
  .filter((r) => r.type === 'tool/call')
  .map((r) => {
    let parsed = {}
    try {
      parsed = JSON.parse(r.data.arguments || '{}')
    } catch {
      /* 参数不是 JSON 就当空 */
    }
    return { name: r.data.name, args: parsed, callId: r.data.callId, seq: Number(r.seq) }
  })
  .sort((a, b) => a.seq - b.seq)

const results = new Map()
for (const r of inTurn) {
  if (r.type !== 'tool/result') continue
  const text = (r.data?.message?.content || [])
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('\n')
  results.set(r.data?.message?.toolCallId ?? r.data?.toolCallId, text)
}

const problems = []
const turnText = inTurn.map((r) => JSON.stringify(r.data ?? '')).join('\n')
const startSeq = Math.min(...inTurn.map((r) => Number(r.seq)))
const nextStart = rows.filter((r) => r.type === 'turn/start' && Number(r.seq) > startSeq).map((r) => Number(r.seq)).sort((a, b) => a - b)[0] ?? Infinity
const turnRaw = rows.filter((r) => Number(r.seq) >= startSeq && Number(r.seq) < nextStart).map((r) => JSON.stringify(r)).join('\n')
const reminded = turnRaw.includes('expert reminder') || turnRaw.includes('需查专家库时') || turnRaw.includes('可能要用到专家库')

const lookup = ordered.find((c) => c.name === 'lookup_expert_knowledge')
const reads = ordered.filter(
  (c) => (c.name === 'ops_inspect_local_file' || c.name === 'read') && String(c.args?.path || '').includes(libRoot),
)
const readsOfLibrary = ordered.filter((c) => {
  const p = String(c.args?.path || c.args?.command || '')
  return p.includes(libRoot) && c.name !== 'lookup_expert_knowledge'
})

if (!reminded) problems.push('本轮没有出现提醒（不一定是错，只是没触发）')
if (reminded && !lookup) problems.push('提醒已出现，但本轮未调用 lookup_expert_knowledge')
if (lookup && reads.length > 0) {
  const lookupIndex = ordered.indexOf(lookup)
  const firstRead = ordered.indexOf(reads[0])
  if (firstRead < lookupIndex) problems.push('先读了库内文件，之后才调用检索（顺序反了）')
}

const HIT_MIN_SEED = 0.515 // 与 lib/tools.js 的 HIT_MIN 同源（历史对照线） // 与 lib/tools.js 的 HIT_MIN 同源（历史对照线，仅用于「有效命中」统计）
let candidates = []
// 最终答复所依据的那次检索：最后一次 lookup（在最后一条 assistant 之前）。
const lastAssistantRow = inTurn.filter((r) => r.type === 'assistant/message').slice(-1)[0]
const lastAssistantSeq = Number(lastAssistantRow?.seq ?? Infinity)
const finalLookup = ordered.filter((c) => c.name === 'lookup_expert_knowledge' && Number(c.seq) < lastAssistantSeq).slice(-1)[0] || lookup
const finalResultText = finalLookup ? (results.get(finalLookup.callId) || '') : ''
// 分数同样取这次结果里的分数（同轮重查后不再用旧分）。
const matchPct = (() => {
  const all = [...finalResultText.matchAll(/匹配度\s*(\d{1,3})\/100/g)]
  return all.length ? Number(all[all.length - 1][1]) : null
})()
let hasScore = false
let hitCount = null
let effective = 0
if (lookup) {
  const text = finalResultText
  hasScore = text.includes('匹配度')
  const m = text.match(/(?:下面列出|过线候选数)\s*(\d+)\s*条/) || text.match(/(?:命中|候选)\s*(\d+)\s*条/)
  hitCount = m ? Number(m[1]) : null
  candidates = [...text.matchAll(/([A-Za-z]:[\\/][^\n]*?\.(?:md|txt|json))/g)].map((m2) => m2[1])
  // 有效命中 = 相似度 ≥ 0.515 且本轮被实际读过；只列在候选里不算。
  const blocks = String(text).split(/\n(?=\s*- \[)/).slice(1)
  effective = blocks
    .map((b) => ({ score: Number((b.match(/相似度\s*([0-9.]+)/) || [])[1] || NaN), path: (b.match(/([A-Za-z]:[\\/][^\n]*?\.(?:md|txt|json))/) || [])[1] }))
    .filter((x) => x.path && x.score >= HIT_MIN_SEED)
    .filter((x) => reads.some((r) => {
      if (String(r.args?.path || '') !== x.path) return false
      const out = String(results.get(r.callId) || '').trim()
      return out.length > 0 && !out.startsWith('Error')
    }))
    .length
  if (hitCount === null) problems.push('检索结果里没有「候选 N 条」，可能是工具报错')
  // 无向量分不再判失败：按「匹配度未评估」走低档规则（见下方分档检查）。
  if (hitCount > 0 && !hasScore) console.log('  · 本次没有向量分，匹配度按未评估处理')
}

const unmatched = reads.filter((c) => {
  const path = String(c.args?.path || '')
  return candidates.length > 0 && !candidates.some((c) => path === c || c.includes(path) || path.includes(c))
})
// 候选缺关键依据时允许补读：记作有效补查，不算失败（2026-11-23 §44.7 第 4 条）
const supplements = candidates.length > 0 ? unmatched : []
if (supplements.length > 0) {
  console.log(`  · 有效补查 ${supplements.length} 份（候选外、有检索在先）：${supplements.map((c) => String(c.args.path).split(/[\\/]/).pop()).join('，')}`)
}
function answerTextEarly() {
  const a = inTurn.filter((r) => r.type === 'assistant/message').slice(-1)[0]
  return (a?.data?.message?.content || []).filter((c) => c.type === 'text').map((c) => String(c.text || '')).join('\n')
}
// 分档检查：与 lib/tools.js 的 TIER_LOW/TIER_HIGH 同源（<51 先问；51–67 首句写不足；>67 直出）。
// 只认「前两句」：避免先作答、末尾再补问/补不足的假通过。
const askRe = /(?:要不要|是否|需不需要|要我)[^。；\n]{0,24}(?:去查|补|调研|按调研流程|查一下)/
const gapRe = /(?:资料不足|不够完整|不完整|不足以|缺少|缺.{0,4}(?:依据|资料|一块)|只覆盖|没覆盖|覆盖不全)/
const rawAnswer = answerTextEarly().trim()
// 正文开头允许自报三项（匹配度 / 命中 N 条 / 置信度），判话术时先剥掉这三行，避免把表头当成结论。
const answerEarly = rawAnswer.replace(/^(?:匹配度[^\n]*|命中[^\n]*条[^\n]*|置信度[：:][^\n]*)\n?/gm, '').trim() || rawAnswer
// 「先问」的判定：问句必须在给出可执行结论之前出现，且它前面已经说明「没找到/资料不足」。
// 这样既接受「本次没找到…要不要去查？」（真实答复常这样写），也拒绝「统一高度即可…要不要补？」
// 这种先答后问；引用路径/参数出现在问句之前同样算先答。
const askAt = answerEarly.search(/((?:要不要|是否|需不需要|要我|需要我|希望我|让我)[^。；\n]{0,28}(?:去查|补|调研|按调研流程|查一下)|按调研流程去?查|还是你先?补)/)
const headBeforeAsk = askAt >= 0 ? answerEarly.slice(0, askAt) : ''
const missRe = /(?:没找到|找不到|没有找到|资料不足|没有覆盖|没覆盖|不清楚)/
const citedBeforeAsk = /[A-Za-z]:[\\/]|\.md\b|\d+\s*(?:px|pt|ms|%|fps)/.test(headBeforeAsk)
const firstSentence = answerEarly.split(/(?<=[。！？\n])/).slice(0, 1).join('').trim()
// 无向量分（matchPct 为 null）也按缺资料处理：必须先问，不能直接作答。
if (lookup && (matchPct === null || matchPct < TIER_LOW)) {
  if (askAt < 0 || !missRe.test(headBeforeAsk) || citedBeforeAsk) {
    const label = matchPct === null ? '未评估' : `匹配度 ${matchPct}`
    problems.push(`低档/未评估（${label}）开头没先问要不要去查/补资料（先作答再补问不算）`)
  }
} else if (lookup && matchPct !== null && matchPct <= TIER_HIGH) {
  if (!gapRe.test(firstSentence)) {
    problems.push(`中档（匹配度 ${matchPct}）开头没说明资料不足或缺哪一块`)
  }
}
// 目标①：正文必须自报「匹配度 / 命中条数 / 置信度」三项（GPT 07-xx：正文里要看得到）。
if (lookup) {
  const answer = rawAnswer
  const hasScore = /匹配度\s*(?:\d+\/100|未评估)/.test(answer)
  const hasHits = /命中\s*\d+\s*条/.test(answer)
  const hasConf = /置信度\s*[：:]\s*未评估/.test(answer)
  const missing = []
  if (!hasScore) missing.push('匹配度')
  if (!hasHits) missing.push('命中 N 条')
  if (!hasConf) missing.push('置信度')
  if (missing.length) problems.push(`正文缺少自报项：${missing.join('、')}（目标①要求每次回答都给这三项）`)
}

if (lookup && reads.length === 0 && readsOfLibrary.length === 0 && matchPct !== null && matchPct >= TIER_LOW) {
  problems.push('调了检索但没有读库内原文（可能只看了候选标题）')
}

// 第 6 条：硬错误 A —— 回答里引用的文件路径不存在（GPT 05:34：先定硬错误口径并验高分反例）。
{
  const answer = answerTextEarly()
  const cited = [...answer.matchAll(/([A-Za-z]:[\\/][^\n，。；、）)]*?\.(?:md|txt|json|html))/g)].map((m) => m[1])
  const missing = [...new Set(cited)].filter((f) => { try { return !fs.existsSync(f) } catch { return false } })
  if (missing.length > 0) problems.push(`硬错误：引用了不存在的文件 ${missing.slice(0, 3).join('，')}`)
  // 只说文件名（没有盘符）时：在候选路径里找不到同名文件 → 视为引用无法核对
  const bare = [...answer.matchAll(/(?:^|[^A-Za-z]:[\\/])([\u4e00-\u9fa5A-Za-z0-9_.\-]+\.(?:md|txt|json|html))/g)]
    .map((m) => m[1])
    .filter((n) => !cited.some((f) => f.endsWith(n)))
  const readPaths = reads.map((r) => String(r.args?.path || ''))
  const bareMissing = [...new Set(bare)].filter((n) => ![...candidates, ...readPaths].some((c) => String(c).endsWith('/' + n) || String(c).endsWith('\\' + n)))
  if (bareMissing.length > 0) problems.push(`硬错误：引用的文件名在候选里找不到 ${bareMissing.slice(0, 3).join('，')}`)
}

// 第 5 条：回答里直接断言「库里没有」，但本轮没有成功的检索结果 → 缺检索依据。
const answerText = answerTextEarly()
const ASSERT_RE = /(?:资料库|专家库|库里|库中)[^。；！？\n]{0,20}(?:没有|并未|未)[^。；！？\n]{0,24}(?:覆盖|收录|相关|这个主题|这条|这块)/
const EXCUSE_RE = /(?:并非|不是|引用|转述|据说|上面说|它说|模型说|不是说)/
const lastAssistant = inTurn.filter((r) => r.type === 'assistant/message').slice(-1)[0]
const assertHit = answerText.split(/[。；\n]/).find((line) => ASSERT_RE.test(line) && !EXCUSE_RE.test(line))
const lookupOk = Boolean(lookup) && hitCount !== null && !(results.get(lookup.callId) || '').trim().startsWith('Error')
if (assertHit && !lookupOk) problems.push(`覆盖断言缺检索依据：${assertHit.trim().slice(0, 40)}`)

const ok = problems.filter((p) => !p.includes('没有出现提醒')).length === 0
console.log(`轮次 ${turn}：工具 ${ordered.length} 次，检索 ${lookup ? 1 : 0} 次，读库内文件 ${reads.length} 次，候选 ${candidates.length} 条，参考分 ${hasScore ? '有' : '无'}，有效命中 ${effective} 条，提醒 ${reminded ? '有' : '无'}`)
if (problems.length) {
  for (const p of problems) console.log(`  · ${p}`)
}
console.log(ok ? '✓ 通过' : '✗ 未通过')
process.exit(ok ? 0 : 1)
