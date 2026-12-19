#!/usr/bin/env node
/**
 * 提醒效果报表：读 trace.jsonl，算「提醒后到底查没查」。
 *
 * 用法：
 *   node scripts/remind-report.mjs            # 全部历史
 *   node scripts/remind-report.mjs --days 7   # 只看最近 7 天
 *   node scripts/remind-report.mjs --trace <path>
 *
 * 默认读 $DSH_EXPERT_ROOT/.trace/trace.jsonl（没设就 ~/AIExperts）。
 * 只读，不写任何文件。
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i > -1 ? process.argv[i + 1] : fallback
}

const root = process.env.DSH_EXPERT_ROOT || join(homedir(), 'AIExperts')
const tracePath = arg('trace', join(root, '.trace', 'trace.jsonl'))
const days = Number(arg('days', 0)) || 0
const since = days > 0 ? Date.now() - days * 86400000 : 0

let raw
try {
  raw = await readFile(tracePath, 'utf8')
} catch (error) {
  console.error(`读不到 trace：${tracePath}\n请用 --trace <path> 指定，或设置 DSH_EXPERT_ROOT。`)
  process.exit(2)
}

const rows = []
for (const line of raw.split('\n')) {
  if (!line.trim()) continue
  let row
  try {
    row = JSON.parse(line)
  } catch {
    continue
  }
  const at = Date.parse(row.ts ?? '')
  if (since && !(at >= since)) continue
  rows.push({ ...row, at })
}

const bySession = new Map()
for (const row of rows) {
  const id = row.session ?? 'unknown'
  const s = bySession.get(id) ?? { reminds: 0, lookups: 0, reads: 0, ingests: 0, afterRemind: 0, remindedLookup: 0 }
  if (row.kind === 'remind') s.reminds += 1
  if (row.kind === 'lookup') {
    s.lookups += 1
    if (row.reminded === true) s.remindedLookup += 1
    if (s.reminds > 0) s.afterRemind += 1
  }
  if (row.kind === 'ref_read') s.reads += 1
  if (row.kind === 'ingest') s.ingests += 1
  bySession.set(id, s)
}

const all = [...bySession.values()]
const reminded = all.filter((s) => s.reminds > 0)
const looked = reminded.filter((s) => s.lookups > 0)
const totalLookups = all.reduce((n, s) => n + s.lookups, 0)
const totalReads = all.reduce((n, s) => n + s.reads, 0)
const repeat = reminded.filter((s) => s.reminds > 1)

const pct = (n, d) => (d ? `${((n / d) * 100).toFixed(1)}%` : 'n/a')
console.log(
  JSON.stringify(
    {
      trace: tracePath,
      windowDays: days || 'all',
      sessions: all.length,
      remindedSessions: reminded.length,
      lookedUpAfterRemind: looked.length,
      lookedUpAfterRemindRate: pct(looked.length, reminded.length),
      remindEvents: all.reduce((n, s) => n + s.reminds, 0),
      lookupEvents: totalLookups,
      refReadEvents: totalReads,
      readsPerLookup: totalLookups ? (totalReads / totalLookups).toFixed(2) : 'n/a',
      lookupFlaggedReminded: all.reduce((n, s) => n + s.remindedLookup, 0),
      sessionsWithRepeatRemind: repeat.length,
      ingestEvents: all.reduce((n, s) => n + s.ingests, 0),
    },
    null,
    2,
  ),
)
