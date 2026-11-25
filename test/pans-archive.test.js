import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PANS_DIR, citationsOf, createPansArchive } from '../lib/pans-archive.js'

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'pans-'))
}

const HITS = [
  { expert: 'ui-design', title: '控件高度不一致', file: 'E:/AIExperts/03-界面与体验/ui-design/references/a.md', score: 0.68 },
  { expert: 'ui-interaction', title: '面板方案', file: 'E:/AIExperts/03-界面与体验/ui-interaction/references/b.md', score: 0.66 },
]

test('citationsOf：认得绝对路径与 references/ 相对路径', () => {
  const text = '依据：E:\\AIExperts\\03-界面与体验\\ui-design\\references\\a.md 与 references/b.md'
  const list = citationsOf(text)
  assert.equal(list.length, 2)
  assert.ok(list.some((x) => x.endsWith('references/a.md')))
  assert.ok(list.includes('references/b.md'))
})

test('查过库并作答：写一份存档，读过的文件与候选对得上', async () => {
  const root = tempRoot()
  try {
    const archive = createPansArchive({ root, config: { enabled: true } })
    archive.noteRetrieval('session-1', { q: '两个按钮高度不一致怎么统一', pct: 77, hits: HITS })
    archive.noteText('session-1', '结论：给同一行按钮定同一个高度。依据：E:/AIExperts/03-界面与体验/ui-design/references/a.md')
    const saved = await archive.flush('session-1', { ts: 1732500000000 })
    assert.ok(saved, '应当落盘')
    const files = readdirSync(join(root, PANS_DIR))
    assert.equal(files.length, 1)
    const record = JSON.parse(readFileSync(join(root, PANS_DIR, files[0]), 'utf8'))
    assert.equal(record.q, '两个按钮高度不一致怎么统一')
    assert.equal(record.matchPct, 77)
    assert.equal(record.hitCount, 2)
    assert.equal(record.citations.length, 1)
    assert.equal(record.reads.length, 1, '引用命中候选，算读过')
    assert.equal(record.archiveOk, true)
    assert.equal(archive.size(), 0, '落盘后清空待写')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('没检索、没答复、或总开关关掉：都不写', async () => {
  const root = tempRoot()
  try {
    const archive = createPansArchive({ root, config: { enabled: true } })
    // 只有答复、没有检索
    archive.noteText('s-a', '我凭记忆答')
    assert.equal(await archive.flush('s-a'), null)
    // 只有检索、没有答复
    archive.noteRetrieval('s-b', { q: 'x', pct: 50, hits: HITS })
    assert.equal(await archive.flush('s-b'), null)
    // 总开关关掉
    const off = createPansArchive({ root, config: { enabled: false } })
    off.noteRetrieval('s-c', { q: 'x', pct: 50, hits: HITS })
    off.noteText('s-c', '答案 E:/AIExperts/03-界面与体验/ui-design/references/a.md')
    assert.equal(await off.flush('s-c'), null)
    assert.equal(existsSync(join(root, PANS_DIR)), false, '一条都不该写')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
