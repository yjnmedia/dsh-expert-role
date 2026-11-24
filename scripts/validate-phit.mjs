#!/usr/bin/env node
/**
 * p_hit 接入自检：用同一份带标签的数据复算分数、分档与指标，并核对与线上公式一致。
 *
 * 用法：node scripts/validate-phit.mjs [数据文件] [--root <专家库>]
 * 默认数据：E:/000Dev/TuoZiWorkbench/.tmp/bench/rescored2.json
 * 退出码：0 = 一致且指标达标；1 = 不一致或数据不足
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '..')
const args = process.argv.slice(2)
const DATA = args.find((a) => !a.startsWith('--')) || 'E:/000Dev/TuoZiWorkbench/.tmp/bench/rescored2.json'

const A = -14.7974
const B = 24.5207
const TIER_LOW = 60
const TIER_HIGH = 80
const pctOf = (s) => Math.max(0, Math.min(100, Math.round((1 / (1 + Math.exp(-(A + B * s)))) * 100)))

let failed = 0
const fail = (msg) => { console.error(`✗ ${msg}`); failed = 1 }

// 1) 与线上实现对齐：从 lib/tools.js 里抠出常量，防止改了公式这边没跟上
const src = fs.readFileSync(path.join(PLUGIN, 'lib', 'tools.js'), 'utf8')
const m = src.match(/Math\.exp\(\s*(-?\d+\.\d+)\s*-\s*(\d+\.\d+)\s*\*\s*(?:s|c\.top1)/)
if (!m) fail('在 lib/tools.js 里找不到 p_hit 公式常量')
else {
  const [a, b] = [Number(m[1]), Number(m[2])]
  if (a !== -A || b !== B) fail(`公式漂移：lib 用 a=${a} b=${b}，本脚本用 a=${A} b=${B}`)
  else console.log(`✓ 公式一致：p = 1/(1+exp(${a} + ${b}·s))`)
}
const tl = src.match(/export const TIER_LOW = (\d+)/)
if (!tl || Number(tl[1]) !== TIER_LOW) fail('TIER_LOW 与脚本不一致')

// 2) 复算指标
const raw = JSON.parse(fs.readFileSync(DATA, 'utf8'))
const rows = (Array.isArray(raw) ? raw : raw.rows || raw.items || []).filter((r) => (r.y === 0 || r.y === 1) && Number.isFinite(r.s1 ?? r.s))
if (rows.length < 30) fail(`可用样本太少：${rows.length}`)
const v = rows.map((r) => {
  const s = r.s1 ?? r.s
  return { y: r.y, s, p: 1 / (1 + Math.exp(-(A + B * s))) }
})

const drift = []
for (const r of rows) {
  const stored = r.p ?? null
  if (stored != null) {
    const expectPct = pctOf(r.s1 ?? r.s)
    const cands = [stored, stored * 100]
    const ok = cands.some((c) => Math.abs(c - expectPct) <= 2)
    if (!ok) drift.push({ id: r.id ?? r.qid, s: r.s1 ?? r.s, stored, expectPct })
  }
}
if (drift.length) {
  console.log(`  历史 p 与复算不一致：${drift.length} 行（多为旧公式留下的行，仅供参考）`)
  for (const d of drift.slice(0, 5)) console.log(`    - ${d.id} s=${Number(d.s).toFixed(3)} 存 ${d.stored} 复算 ${d.expectPct}`)
  if (drift.length > Math.max(10, rows.length * 0.1)) fail(`历史 p 漂移过多（${drift.length}/${rows.length}），先统一口径`)
}

const pos = v.filter((x) => x.y === 1).length
const neg = v.length - pos
let auc = 0
for (const a of v.filter((x) => x.y === 1)) {
  auc += v.filter((b) => b.y === 0 && b.p < a.p).length + 0.5 * v.filter((b) => b.y === 0 && b.p === a.p).length
}
auc /= pos * neg
const brier = v.reduce((acc, x) => acc + (x.p - x.y) ** 2, 0) / v.length

console.log(`样本 ${v.length}（正 ${pos} / 负 ${neg}）AUC ${auc.toFixed(4)} Brier ${brier.toFixed(4)}`)
if (auc < 0.7) fail(`AUC ${auc.toFixed(4)} 低于 0.70 门槛`)

// 相似度工作点（不换算成分数），与上面按分数的分档互相独立
for (const [lo, hi] of [[0, 0.6], [0.6, 0.66], [0.66, 1.01]]) {
  const seg = v.filter((x) => x.s >= lo && x.s < hi)
  if (!seg.length) continue
  const tp = seg.filter((x) => x.y === 1).length
  console.log(`  s∈[${lo},${hi === 1.01 ? 1 : hi}) 共 ${seg.length}｜正 ${tp}｜负 ${seg.length - tp}`)
}

for (const th of [0.62, 0.66]) {
  const rel = v.filter((x) => x.s >= th)
  const tp = rel.filter((x) => x.y === 1).length
  const fp = rel.filter((x) => x.y === 0).length
  console.log(`  s>=${th} 放行 ${rel.length}｜误放 ${fp}（${((fp / neg) * 100).toFixed(1)}%）｜召回 ${tp}（${((tp / pos) * 100).toFixed(1)}%）`)
}

// 3) 分档计数（与工具层同一口径）
const tiers = { low: 0, mid: 0, high: 0 }
for (const x of v) {
  const p = pctOf(x.s)
  if (p < TIER_LOW) tiers.low += 1
  else if (p < TIER_HIGH) tiers.mid += 1
  else tiers.high += 1
}
console.log(`  分档：<${TIER_LOW} ${tiers.low}｜${TIER_LOW}–${TIER_HIGH} ${tiers.mid}｜>=${TIER_HIGH} ${tiers.high}`)
const lowLeak = v.filter((x) => pctOf(x.s) < TIER_LOW && x.y === 1).length
if (lowLeak > 0) console.log(`  注意：低档里有 ${lowLeak} 条正例会被拦下（先问后答，不是错）`)

console.log(failed ? 'FAILED' : 'OK')
process.exitCode = failed
