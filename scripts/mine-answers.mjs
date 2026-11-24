#!/usr/bin/env node
/**
 * 从真实会话里挖「作答了但可能没证据」的回合，导出给人工判定（p_ans 的 A 标签）。
 *
 * 用法：node scripts/mine-answers.mjs [--sessions <目录>] [--min 60] [--limit 30]
 *
 * 按「回合」聚合：一条非注入的用户消息开启一回合，回合内所有 assistant 文本里
 * **最后一条**才是最终可见答复；同时收集该回合的工具调用（读取路径）。
 * 只读，不写任何文件。
 */
import fs from 'node:fs'
import path from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const args = process.argv.slice(2)
const pick = (n, d) => (args.indexOf(n) >= 0 && args[args.indexOf(n) + 1] ? args[args.indexOf(n) + 1] : d)
const SESSIONS = pick('--sessions', 'C:/Users/Admin/.dsh/sessions/--E-000Dev-TuoZiWorkbench--')
const MIN = Number(pick('--min', '60'))
const LIMIT = Number(pick('--limit', '30'))

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function decodeSession(file) {
  const buf = fs.readFileSync(file)
  if (!file.endsWith('.zstd')) return buf.toString('utf8')
  const marks = []
  for (let i = buf.indexOf(MAGIC); i !== -1; i = buf.indexOf(MAGIC, i + 4)) marks.push(i)
  const parts = []
  for (let k = 0; k < marks.length; k += 1) {
    const end = k + 1 < marks.length ? marks[k + 1] : buf.length
    try {
      parts.push(zstdDecompressSync(buf.subarray(marks[k], end)))
    } catch {
      /* 残帧 */
    }
  }
  return Buffer.concat(parts).toString('utf8')
}

function textsOf(v, out = []) {
  if (!v) return out
  if (Array.isArray(v)) {
    for (const x of v) textsOf(x, out)
    return out
  }
  if (typeof v === 'object') {
    if (typeof v.text === 'string') out.push(v.text)
    for (const k of Object.keys(v)) if (k !== 'text') textsOf(v[k], out)
  }
  return out
}


const isCoT = (t) => {
  const head = t.trim().slice(0, 40)
  if (/^(Let me|The user|I need|I'll|I will|User:|GPT replied|Now |So |We )/.test(head)) return true
  const ascii = (t.match(/[A-Za-z]/g) || []).length
  const cjk = (t.match(/[\u4e00-\u9fff]/g) || []).length
  return ascii > 40 && ascii > cjk * 2
}

// 子会话（final answer 回传父会话）不算用户可见答复，整段跳过
const isChildSession = (raw) => raw.includes('Your final answer is delivered automatically')

const isInjected = (t) =>
  /^Time sampled while preparing turn/.test(t) || /^<system-reminder>/.test(t) || /^Current runtime context/.test(t)

const rows = []
for (const dir of fs.readdirSync(SESSIONS)) {
  const file = path.join(SESSIONS, dir, 'session.v4.jsonl.zstd')
  if (!fs.existsSync(file)) continue
  let raw
  try {
    raw = decodeSession(file)
  } catch {
    continue
  }
  if (isChildSession(raw)) continue
  let turn = null
  const flush = () => {
    if (!turn) return
    const visible = turn.assistant.filter((t) => !isCoT(t))
    const withScore = visible.filter((t) => /匹配度\s*\d+\s*\/\s*100/.test(t))
    const final = (withScore.length ? withScore[withScore.length - 1] : visible[visible.length - 1] ?? '').trim()
    if (final) {
      // 纳入条件（GPT 11-24 23:34 定）：该回合真的调用过检索工具 + 有用户原问 + 发出实质答复。
      // 分数只作提示，不作筛选；是否有引用也不作筛选。
      const looked = turn.tools.includes('lookup_expert_knowledge') || turn.tools.includes('expert_find')
      const m = final.match(/匹配度\s*(\d+)\s*\/\s*100/)
      if (looked && final.length > 30) {
        rows.push({
          dir,
          turnNo: turn.no,
          q: turn.user,
          final,
          score: m ? Number(m[1]) : null,
          reads: turn.reads,
          tools: turn.tools,
          looksLikePrompt: /抽样|你在做|请只|固定格式/.test(turn.user)
        })
      }
    }
    turn = null
  }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let rec
    try {
      rec = JSON.parse(line)
    } catch {
      continue
    }
    const type = rec?.type ?? ''
    const data = rec?.data ?? rec
    if (type === 'user/message') {
      const t = textsOf(data).join('\n').trim()
      if (!t || isInjected(t)) continue
      flush()
      turn = { no: rows.length + 1, user: t.slice(0, 500), assistant: [], reads: [], tools: [] }
      continue
    }
    if (!turn) continue
    if (type.startsWith('assistant')) {
      const t = textsOf(data).join('\n').trim()
      if (t) turn.assistant.push(t)
      continue
    }
    if (type === 'tool/call') {
      const name = data?.name ?? ''
      const a = data?.arguments ?? data?.args ?? {}
      turn.tools.push(name)
      if (name === 'ops_inspect_local_file' && (a.path || a.file_path)) turn.reads.push(String(a.path ?? a.file_path))
    }
  }
  flush()
}

const real = rows.filter((r) => !r.looksLikePrompt)
const band = (r) => (r.score === null ? 'no-score' : r.score < 60 ? 'lt60' : r.score <= 80 ? '60-80' : 'gt80')
const groups = { 'no-score': [], lt60: [], '60-80': [], gt80: [] }
for (const r of real) groups[band(r)].push(r)
const perBand = Number(pick('--per-band', '6'))
const picked = []
for (const k of Object.keys(groups)) picked.push(...groups[k].slice(0, perBand))

const out = []
out.push('# p_ans 候选答复（待判）\n')
out.push(`纳入条件：该回合调用过检索工具（lookup/expert_find）＋有用户原问＋最终答复非空；分数只作提示，不作筛选。\n`)
out.push(`总回合（调过检索、有原问、有答复）：${rows.length}；剔除疑似指令后：${real.length}\n`)
out.push(`分档计数：无分数 ${groups['no-score'].length}｜<60 ${groups.lt60.length}｜60–80 ${groups['60-80'].length}｜>80 ${groups.gt80.length}\n`)
out.push(`本文件按每档最多 ${perBand} 条抽样，共 ${picked.length} 条待人工四问核验。\n`)
for (const r of picked) {
  out.push(`\n===CAND===\n${r.dir}（第 ${r.turnNo} 个真实回合）\n`)
  out.push(`- 匹配度：${r.score === null ? '（答复里没有）' : r.score}\n`)
  out.push(`- 疑似指令而非真实用户原问：${r.looksLikePrompt ? '是' : '否'}\n`)
  out.push(`- 本轮工具：${[...new Set(r.tools)].join('、') || '无'}\n`)
  out.push(`- 读取路径：${r.reads.length ? r.reads.map((p) => `\`${p}\``).join('；') : '无'}\n`)
  out.push(`- 原问：\n\n\`\`\`\n${r.q}\n\`\`\`\n`)
  out.push(`- 最终答复（末条 assistant）：\n\n\`\`\`\n${r.final.slice(0, 4000)}\n\`\`\`\n`)
}
process.stdout.write(out.join(''))
