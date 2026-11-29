import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const src = fs.readFileSync(path.join(HERE, '..', 'lib', 'tools.js'), 'utf8')

const pct = (s) => Math.round((1 / (1 + Math.exp(14.7974 - 24.5207 * s))) * 100)

test('p_hit 公式与切点锚定：0.62→60，0.66→80', () => {
  assert.equal(pct(0.62), 60)
  assert.equal(pct(0.66), 80)
  assert.match(src, /Math\.exp\(14\.7974 - 24\.5207 \*/)
  // 2026-11-29 用户定：分界线只剩 80，<80 一律先问用户；60 这条旧线已撤。
  assert.match(src, /export const TIER_ASK = 80/)
  assert.doesNotMatch(src, /TIER_LOW = 60/)
})

test('p_hit 单调且落在 0–100', () => {
  const xs = [0.2, 0.4, 0.5, 0.6, 0.62, 0.66, 0.8]
  const ys = xs.map(pct)
  for (let i = 1; i < ys.length; i += 1) assert.ok(ys[i] >= ys[i - 1], `应单调：${xs[i]}`)
  assert.equal(ys[0], 0)
  assert.ok(ys[ys.length - 1] >= 99)
})
