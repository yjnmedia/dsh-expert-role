#!/usr/bin/env node
/**
 * 找「真实入口先问后答」证据：低档（<60、不返回候选）之后，助手第一句是否在问要不要去查。
 *
 * 用法：node scripts/find-low-ask.mjs [--dir <sessions 根>] [--limit 50]
 * 输出：命中的会话/轮次 + 助手首句；无命中时明确说「没找到」。
 */
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { createZstdDecompress } from 'node:zlib'

const args = process.argv.slice(2)
const dirArg = args.indexOf('--dir')
const limArg = args.indexOf('--limit')
const ROOT = dirArg >= 0 ? args[dirArg + 1] : 'C:/Users/Admin/.dsh/sessions'
const LIMIT = limArg >= 0 ? Number(args[limArg + 1]) : 50

async function readSession(p) {
  const buf = fs.readFileSync(p)
  if (!p.endsWith('.zstd')) return buf.toString('utf8')
  const chunks = []
  await new Promise((resolve, reject) => {
    const dec = createZstdDecompress()
    dec.on('data', (c) => chunks.push(c))
    dec.on('end', resolve)
    dec.on('error', reject)
    Readable.from([buf]).pipe(dec)
  })
  return Buffer.concat(chunks).toString('utf8')
}

const ASK = /(要不要|是否|需不需要|行不行|可不可以|要去查|要不要我|要我去)/
const walk = (d, out = []) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (e.name.startsWith('session.v4.jsonl')) out.push(p)
  }
  return out
}

const files = walk(ROOT).slice(0, LIMIT)
const hits = []
for (const f of files) {
  let raw
  try { raw = await readSession(f) } catch { continue }
  const texts = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try { texts.push(JSON.parse(line)) } catch {}
  }
  // 找「低档信号」出现的位置，再往后找第一条 assistant 文本
  for (let i = 0; i < texts.length; i += 1) {
    const s = JSON.stringify(texts[i])
    if (!s.includes('本次不返回候选') && !s.includes('档位：<60')) continue
    for (let j = i + 1; j < Math.min(i + 12, texts.length); j += 1) {
      const t = texts[j]
      if (t.type !== 'assistant/message') continue
      const body = (t.data?.stream || []).filter((b) => b.type === 'text').map((b) => b.text).join('') || ''
      if (!body) continue
      const first = body.split(/[。！\n]/)[0] || ''
      hits.push({ file: path.basename(path.dirname(f)), turnish: i, ask: ASK.test(first), first: first.slice(0, 80) })
      break
    }
  }
}

console.log(`扫描 ${files.length} 个会话，低档后命中 assistant 文本 ${hits.length} 处，其中首句在问「要不要查」的 ${hits.filter((h) => h.ask).length} 处`)
for (const h of hits.slice(0, 10)) console.log(`  ${h.ask ? '✓' : '·'} ${h.file}#${h.turnish} ${h.first}`)
process.exit(0)
