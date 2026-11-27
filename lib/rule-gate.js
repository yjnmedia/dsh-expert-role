import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

/**
 * 入库前的强制规则闸门：所有写入路径必须先取到这份标准的全文，并在同一次流程里
 * 带着审查理由提交；服务端校验读取记录、规则版本和正文结构，缺一项就不搬文件。
 */
export const RULE_REL = '08-专业技术/expert-library/references/kb-content-admission-standard.md'
export const RULE_TTL_MS = 60 * 60 * 1000
export const MIN_REVIEW = 40

/** 读取记录只在内存里：插件重启即失效，逼着重新读一遍标准。 */
const reads = new Map()

function prune() {
  const now = Date.now()
  for (const [id, record] of reads) if (now - record.at > RULE_TTL_MS) reads.delete(id)
}

/** 当前标准文件的版本号与全文。版本取正文摘要，标准改动即换版。 */
export async function currentRule(library) {
  const absolute = path.join(library.root, RULE_REL)
  const text = await readFile(absolute, 'utf8').catch(() => undefined)
  if (text === undefined) throw new Error(`读不到入库标准：${absolute}（缺少标准时不允许入库）`)
  const version = 'kb-admission@' + createHash('sha256').update(text).digest('hex').slice(0, 8)
  return { rel: RULE_REL, absolute, version, text }
}

/** 执行入口调用：返回整份标准，并记下「这次流程读过」。 */
export async function readRule(library) {
  const rule = await currentRule(library)
  prune()
  const id = randomUUID()
  reads.set(id, { version: rule.version, at: Date.now(), rel: rule.rel })
  return { id, ...rule }
}

/** 只查版本、不记读取，供测试和排障用。 */
export async function ruleVersion(library) {
  return (await currentRule(library)).version
}

/** 能确定的结构项自动检查；出处是否真支持、跨项目复用性由调用方写进审查理由。 */
export function checkStructure(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const headingAt = lines.findIndex((line) => /^#\s+\S/.test(line))
  const body = headingAt === -1 ? lines : lines.slice(headingAt + 1)
  const sectionAt = body.findIndex((line) => /^##\s+/.test(line))
  const intro = (sectionAt === -1 ? body : body.slice(0, sectionAt)).join('\n').trim()
  const missing = []
  if (intro.replace(/\s/g, '').length < 40) missing.push('首段没有讲清用途、对象、内容和依据（至少 40 字，且放在第一个二级标题之前）')
  if (!/^##\s*参考文献/m.test(String(text ?? '')) && !/\[\d+\]/.test(String(text ?? '')))
    missing.push('没有可定位的来源：文末缺少「## 参考文献」，正文也没有编号引用')
  return { ok: missing.length === 0, missing }
}

/**
 * 写入前校验。gate = { ruleReadId, review }；text 是要入库的正文。
 * 返回 { ok, version, missing[] }，missing 是给人看的缺项。
 */
export async function checkGate(library, gate = {}, text = '') {
  const rule = await currentRule(library)
  const missing = []
  const id = String(gate.ruleReadId ?? '').trim()
  const review = String(gate.review ?? '').trim()
  prune()
  const record = id ? reads.get(id) : undefined
  if (!record) missing.push('这次流程还没读入库标准：先通过入口取一次标准全文，再提交')
  else {
    if (record.version !== rule.version) missing.push(`入库标准已换版（读过 ${record.version}，现在是 ${rule.version}），请重新读取`)
    if (Date.now() - record.at > RULE_TTL_MS) missing.push('读取记录超过 1 小时已失效，请重新读取标准')
  }
  if (review.replace(/\s/g, '').length < MIN_REVIEW)
    missing.push(`审查理由太短（至少 ${MIN_REVIEW} 字）：写清用途、依据来源、可复用性`)
  const structure = checkStructure(text)
  missing.push(...structure.missing)
  return { ok: missing.length === 0, version: rule.version, missing }
}

/** 测试用：清掉内存里的读取记录。 */
export function forgetReads() {
  reads.clear()
}
