import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readOutsideWrites, recordOutsideWrite, clearOutsideWrite } from '../lib/outside-writes.js'

test('记一条库外产出，同一文件只更新时间', async () => {
  const root = await mkdtemp(join(tmpdir(), 'outside-'))
  await recordOutsideWrite(root, { file: 'D:/a/one.md', session: 's1', ts: 1 })
  await recordOutsideWrite(root, { file: 'D:/a/two.md', session: 's2', ts: 2 })
  await recordOutsideWrite(root, { file: 'D:/a/one.md', session: 's1', ts: 9 })
  const list = await readOutsideWrites(root)
  assert.equal(list.length, 2)
  assert.equal(list.find((item) => item.file === 'D:/a/one.md').ts, 9)
})

test('入库后清掉那一条', async () => {
  const root = await mkdtemp(join(tmpdir(), 'outside-'))
  await recordOutsideWrite(root, { file: 'D:/a/one.md', session: 's1', ts: 1 })
  assert.deepEqual(await clearOutsideWrite(root, 'D:/a/one.md'), { removed: 1 })
  assert.equal((await readOutsideWrites(root)).length, 0)
})

test('表坏了当空表，不抛错', async () => {
  const root = await mkdtemp(join(tmpdir(), 'outside-'))
  assert.deepEqual(await readOutsideWrites(root), [])
})
