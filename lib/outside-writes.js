import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const OUTSIDE_FILE = join('.trace', 'outside-writes.json')
const MAX_ENTRIES = 200

// 同一轮里可能连着写十几个文件：读-改-写必须串行，否则后一条会覆盖前一条。
let chain = Promise.resolve()
function serial(task) {
  const next = chain.then(task)
  chain = next.catch(() => {})
  return next
}

export function outsidePath(root) {
  return join(root, OUTSIDE_FILE)
}

/** 读「写在库外、还没入库」的清单；坏了就当空表。 */
export async function readOutsideWrites(root) {
  try {
    const raw = await readFile(outsidePath(root), 'utf8')
    const list = JSON.parse(raw)
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

/**
 * 记一条库外产出。只认路径 + 哪个会话 + 什么时候，不存对话正文。
 * 同一文件重复写只更新时间，避免刷屏。
 */
export function recordOutsideWrite(root, entry) {
  return serial(() => doRecord(root, entry))
}

async function doRecord(root, entry) {
  const file = String(entry?.file ?? '').trim()
  if (!file) return { added: false }
  const list = await readOutsideWrites(root)
  const now = entry?.ts ?? Date.now()
  const same = list.findIndex((item) => item.file === file)
  if (same >= 0) {
    list[same] = { ...list[same], ts: now }
    await save(root, list)
    return { added: false, updated: true }
  }
  list.unshift({ file, session: String(entry?.session ?? ''), ts: now })
  await save(root, list.slice(0, MAX_ENTRIES))
  return { added: true }
}

export function clearOutsideWrite(root, file) {
  return serial(() => doClear(root, file))
}

async function doClear(root, file) {
  const list = await readOutsideWrites(root)
  const next = list.filter((item) => item.file !== String(file ?? ''))
  await save(root, next)
  return { removed: list.length - next.length }
}

async function save(root, list) {
  const path = outsidePath(root)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(list, null, 2) + '\n', 'utf8')
}
