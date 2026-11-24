#!/usr/bin/env node
/**
 * p_hit 接入后观测：拿一组题跑线上检索，记录每题 s1、显示分、档位、返回条数。
 * 不做标注、不算指标，只用来确认「实际接入后用户会看到什么」。
 *
 * 用法：node scripts/observe-phit.mjs <questions.jsonl> [--out report.json] [--root <专家库>]
 * 题面格式：每行 {"qid":"...","q":"..."}
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '..')
const args = process.argv.slice(2)
const file = args.find((a) => !a.startsWith('--'))
const outArg = args.indexOf('--out')
const rootArg = args.indexOf('--root')
const OUT = outArg >= 0 ? args[outArg + 1] : path.join(PLUGIN, '.tmp', 'observe-phit.json')
const ROOT = rootArg >= 0 ? args[rootArg + 1] : process.env.DSH_EXPERT_ROOT || 'E:/000Dev/AIExperts'

if (!file) {
  console.error('用法：node scripts/observe-phit.mjs <questions.jsonl>')
  process.exit(1)
}

const { ExpertLibrary } = await import('../lib/library.js')
const { createRetriever } = await import('../lib/retrieval.js')
const { resolveModelDir } = await import('../lib/models.js')

const lib = new ExpertLibrary(ROOT)
const experts = await lib.listExperts()
const modelDir = resolveModelDir({ root: ROOT, pluginDir: PLUGIN }).dir
const retriever = await createRetriever({
  library: lib,
  experts,
  cachePath: path.join(ROOT, '.cache', 'docindex.json'),
  baseDir: modelDir,
})

const qs = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
const pctOf = (s) => Math.max(0, Math.min(100, Math.round((1 / (1 + Math.exp(14.7974 - 24.5207 * s))) * 100)))
const tierOf = (p) => (p < 60 ? 'low' : p < 80 ? 'mid' : 'high')

const rows = []
for (const q of qs) {
  const res = await retriever.retrieve(q.q, { k: 8 })
  const s1 = res.top?.[0]?.score ?? null
  const pct = s1 == null ? null : pctOf(s1)
  rows.push({
    qid: q.qid,
    q: q.q,
    mode: res.mode ?? null,
    hits: res.top?.length ?? 0,
    s1: s1 == null ? null : Number(s1.toFixed(6)),
    pct,
    tier: pct == null ? 'none' : tierOf(pct),
    top3: (res.top || []).slice(0, 3).map((t) => t.file),
  })
}

const dist = rows.reduce((acc, r) => ((acc[r.tier] = (acc[r.tier] || 0) + 1), acc), {})
const report = {
  generated_at: new Date().toISOString(),
  root: ROOT,
  questions: rows.length,
  tier_distribution: dist,
  rows,
}
fs.mkdirSync(path.dirname(OUT), { recursive: true })
fs.writeFileSync(OUT, JSON.stringify(report, null, 1))

console.log(`题数 ${rows.length}｜档位分布 ${JSON.stringify(dist)}`)
for (const r of rows.slice(0, 8)) console.log(`  ${r.qid} ${r.tier} ${r.pct ?? '-'} 分｜s1=${r.s1 ?? '-'}`)
console.log(`报告：${OUT}`)
process.exit(0)
