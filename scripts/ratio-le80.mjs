// 裁决三(a)：冻结 171 题上，现行 pctOf() 会判 ≤80 的题有多少
// 用法：node scripts/ratio-le80.mjs [scores.json]
// 数据：由调用方传入本地评测集 JSON（含 label、s1；label=1 表示已标「库里有合用资料」）
import { readFileSync } from 'node:fs'
import { pctOf } from '../lib/tools.js'

const path = process.argv[2]
if (!path) {
  console.error('用法：node scripts/ratio-le80.mjs <scores.json>')
  process.exit(2)
}
const rows = JSON.parse(readFileSync(path, 'utf8'))
const inside = rows.filter((r) => r.label === 1)
const outside = rows.filter((r) => r.label === 0)
const pct = (r) => pctOf(r.s1)

const lowInside = inside.filter((r) => pct(r) <= 80)
const highOutside = outside.filter((r) => pct(r) > 80)
const band = { '<60': 0, '60-80': 0, '81+': 0 }
for (const r of rows) {
  const v = pct(r)
  band[v < 60 ? '<60' : v <= 80 ? '60-80' : '81+'] += 1
}
const median = (list) => {
  const s = list.map(pct).sort((a, b) => a - b)
  return s.length ? s[Math.floor(s.length / 2)] : null
}

console.log(JSON.stringify({
  file: path,
  rows: rows.length,
  labeledInside: inside.length,
  labeledOutside: outside.length,
  insideButLe80: lowInside.length,
  insideButLe80Rate: +(lowInside.length / inside.length).toFixed(4),
  outsideButGt80: highOutside.length,
  outsideButGt80Rate: +(highOutside.length / outside.length).toFixed(4),
  band,
  medianInside: median(inside),
  medianOutside: median(outside),
}, null, 2))
