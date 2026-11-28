import { createHash, randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'

/**
 * 入库前的强制规则闸门：所有写入路径必须先取到这份标准的全文，并在同一次流程里
 * 带着审查理由提交；服务端校验读取记录、规则版本和正文结构，缺一项就不搬文件。
 */
export const RULE_REL = '08-专业技术/expert-library/references/kb-content-admission-standard.md'
export const RULE_TTL_MS = 60 * 60 * 1000
export const MIN_REVIEW = 40

/** 统一模板的四个正文节（加上首段、标题、参考文献，合起来就是模板七段）。 */
export const TEMPLATE_SECTIONS = ['适用范围与关键结论', '方法或查阅表', '可复用模板或案例', '已知限制']

/** 泛用资料不该出现的项目管理词：写了就说明这份东西是给自己/本项目看的进度记录。 */
const PROJECT_WORDS = /待办|本次会话|本轮会话|进度账本|\bTODO\b/gi
const TITLE_WORDS = /进度|待办|工作记录|会话记录|\bTODO\b/i

/**
 * 项目痕迹：只改了节标题、正文仍留着项目执行记录的资料会命中这几类。
 * 勾选清单、进度状态表、工作日志时间戳都只在「一个项目正在做」时才出现，
 * 泛用资料不该带这些；代码块里的示例写法不算（先剥围栏再判断）。
 */
const TRACE_PATTERNS = [
  { re: /^[ \t]*[-*+][ \t]*\[[ xX]\][ \t]+\S/m, why: '勾选清单' },
  { re: /执行账本|进度账本|任务清单|执行记录/, why: '账本类说法' },
  { re: /^[ \t]*\|[ \t]*(?:done|doing|todo|pending|完成|进行中|待办)[ \t]*\|/im, why: '进度状态表' },
  { re: /\b20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}/, why: '工作日志时间戳' }
]

/**
 * 节标题本身就是一条按天记的日志：以日期（可带时刻）打头，或写成「…之后：」。
 * 「已知限制（2026-11-27 复核）」这类把复核日期放在括号里的不算——那是证据日期，不是日志。
 */
const DATED_HEADING =
  /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[ T]\d{1,2}:\d{2})?(?:\s|：|:|$)|^\d{1,2}:\d{2}\s*之后/

/** 模板检查：七段是否写全、标题与正文有没有项目进度类词。返回缺项数组。 */
export function checkTemplate(text) {
  const src = String(text ?? '')
  const missing = []
  const headings = [...src.matchAll(/^##\s+(.+?)\s*$/gm)].map((m) => m[1].trim())
  const lack = TEMPLATE_SECTIONS.filter((name) => !headings.some((h) => h === name || h.startsWith(name)))
  if (lack.length > 0)
    missing.push(`模板缺节：${lack.join('、')}。按模板七段写全（标题、首段、${TEMPLATE_SECTIONS.join('、')}、参考文献），模板见 ${RULE_REL}`)
  const title = (src.match(/^#\s+(.+)$/m) ?? [])[1] ?? ''
  if (TITLE_WORDS.test(title)) missing.push(`标题不能写项目进度或内部事项（「${title.trim()}」）：改成读者会查的问题或结论`)
  const hits = [...src.matchAll(PROJECT_WORDS)].map((m) => m[0])
  if (hits.length > 0) {
    const unique = [...new Set(hits.map((h) => h.toLowerCase()))]
    missing.push(`正文出现项目管理词（${unique.join('、')}）：泛用资料只写结论、方法、模板和限制，项目进度与待办留在项目文档里`)
  }
  const traceSrc = stripFences(src).join('\n')
  const traces = [...new Set(TRACE_PATTERNS.filter((p) => p.re.test(traceSrc)).map((p) => p.why))]
  if (traces.length > 0)
    missing.push(`正文留着项目痕迹（${traces.join('、')}）：只换节标题不算改成泛用资料，把执行记录改写成「结论—条件—做法—边界」或移出资料库`)
  const dated = [...new Set([...traceSrc.matchAll(/^##\s+(.+?)\s*$/gm)].map((m) => m[1].trim()))].filter((h) =>
    DATED_HEADING.test(h),
  )
  if (dated.length > 0)
    missing.push(
      `节标题带日期（${dated.slice(0, 3).join('、')}${dated.length > 3 ? ' 等' : ''}）：按天追加的工作日志不算资料，把新结论并进正文四节再删掉日志节`,
    )
  const tail = sectionsAfterReferences(traceSrc)
  if (tail.length > 0)
    missing.push(
      `参考文献之后还有节（${tail.slice(0, 3).join('、')}${tail.length > 3 ? ' 等' : ''}）：来源段必须是正文最后一段，入库后追加的内容要并进正文再重新过闸`,
    )
  missing.push(...checkUsage(src))
  return missing
}

/**
 * 首段要有「什么时候用：…」这一句。
 * 检索是按「问题 ↔ 资料」的相似度算分，读者用的词和作者写的词对不上就会漏；实测同一份资料补上这句，
 * 从 45 分升到 85 分（句子不必出现提问里的原词）。只写「需要时」这种空话不算，它没交代任何情形。
 */
const USAGE_MIN = 15
export function checkUsage(text) {
  const src = String(text ?? '')
  const head = src.split(/^##\s/m)[0] ?? ''
  const m = head.match(/什么时候用\s*[：:]\s*([^\n]*)/)
  if (!m)
    return [
      '首段缺「什么时候用：…」一句：写清读者会在什么情形下查这篇（≥15 字，不能只写「需要时」）。检索按问题与资料相似度算分，缺这句会让资料在真实问法下分数偏低',
    ]
  const body = m[1].replace(/[。．.\s]+$/g, '').replace(/\s/g, '')
  if (body.length < USAGE_MIN)
    return [`「什么时候用」后面太短（现在 ${body.length} 字，至少要 ${USAGE_MIN} 字）：写清具体情形和读者会怎么问，不能只写「需要时」`]
  return []
}

/** 「## 参考文献」之后还出现的二级节名（剥围栏后）。 */
export function sectionsAfterReferences(text) {
  const lines = stripFences(text).join('\n').split(/\r?\n/)
  const start = lines.findIndex((line) => /^##\s*参考文献/.test(line))
  if (start === -1) return []
  return lines
    .slice(start + 1)
    .filter((line) => /^##\s+/.test(line))
    .map((line) => line.replace(/^##\s+/, '').trim())
}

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

const BAD_SOURCE = /待核|缺口|原文未取到|未找到原文|没有可定位来源|无出处/
const URL_RE = /https?:\/\/[^\s，,；;）)\]】]+/i
// 带盘符或以「目录/文件」形态出现的路径；扩展名不限（源码、json、数据文件都常被引用）
const PATH_RE = /((?:[A-Za-z]:[\\/])?[^\s`<>"'()（）：:,，;；\[\]]*[\\/][^\s`<>"'()（）：:,，;；\[\]]*)(?::(\d+)(?:[-–](\d+))?)?/g
const BARE_FILE_RE = /([^\s`<>"'()（）：,，;；\[\]]+\.(?:md|json|mjs|js|ts|tsx|px|py|kt|java|txt|log|docx|xlsx|html|css|yml|yaml|toml|xml|sh|bat|ps1))(?::(\d+)(?:[-–](\d+))?)?/gi
const BOOK_RE = /作者|机构|出版社|主编|编著|著|译/
const STANDARD_RE = /\b(?:GB|GB\/T|ISO|IEC|JB\/T|YY|QB\/T|SJ\/T|HG\/T)\s?\d+(?:[.\-]\d+)*/

/** 去掉围栏代码块：模板里的示例参考文献不算真条目。 */
function stripFences(text) {
  const out = []
  let fenced = false
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced
      continue
    }
    if (!fenced) out.push(line)
  }
  return out
}

/** 是否真有「## 参考文献」段（模板里的围栏代码不算）。 */
export function hasReferenceSection(text) {
  return stripFences(text).some((line) => /^##\s*参考文献/.test(line))
}

/** 取出「## 参考文献」段里的条目：列表项各算一条，续行并到上一条。 */
export function referenceEntries(text) {
  const lines = stripFences(text)
  const start = lines.findIndex((line) => /^##\s*参考文献/.test(line))
  if (start === -1) return []
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i])) {
      end = i
      break
    }
  }
  const entries = []
  for (const raw of lines.slice(start + 1, end)) {
    const line = raw.trim()
    if (!line) continue
    if (/^[-*+]\s+/.test(line) || /^\[\d+\]/.test(line) || /^\d+[.、)]/.test(line)) entries.push(line)
    else if (entries.length > 0) entries[entries.length - 1] += ' ' + line
  }
  return entries
}

async function lineCount(file) {
  const text = await readFile(file, 'utf8').catch(() => undefined)
  if (text === undefined) return undefined
  return text.split(/\r?\n/).length
}

function basesFor(root, docDir) {
  const bases = []
  if (docDir) {
    bases.push(docDir, path.dirname(docDir))
  }
  if (root) bases.push(root)
  return bases
}

async function resolveCandidate(raw, from, to, bases) {
  const cleaned = raw.replace(/[`<>"']/g, '').replace(/[\\/]+$/, '').replace(/\\/g, '/')
  const pieces = /^[A-Za-z]:\//.test(cleaned) ? [cleaned] : bases.map((base) => path.join(base, cleaned))
  let firstMissing
  for (const absolute of pieces) {
    const info = await stat(absolute).catch(() => undefined)
    if (!info) {
      firstMissing ??= absolute
      continue
    }
    if (!info.isFile()) return { ok: true }
    if (from !== undefined) {
      const count = await lineCount(absolute)
      if (count !== undefined && (from > count || to > count))
        return { ok: false, reason: `行号超出文件长度（文件 ${count} 行，引用写到第 ${to} 行）：${cleaned}` }
    }
    return { ok: true }
  }
  return { ok: false, reason: `指向的库内文件不存在：${cleaned}`, missing: firstMissing }
}

/**
 * 来源可定位：每条参考文献要么指向库内真实文件（带行号时行号不能超出文件长度），
 * 要么带原文链接，要么是作者/出版社 + 年份的书目。标着「待核」「缺口」的不算来源。
 * options.root 是专家库根；options.docDir 是当前文档所在目录，相对路径先按它解析。
 */
export async function checkSources(text, options = {}) {
  const root = options.root
  const bases = basesFor(root, options.docDir)
  if (!hasReferenceSection(text)) return []
  const entries = referenceEntries(text)
  const missing = []
  let located = 0
  let attempted = 0
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    const label = `参考文献第 ${i + 1} 条`
    const brief = entry.length > 48 ? entry.slice(0, 48) + '…' : entry
    const bad = BAD_SOURCE.test(entry)
    if (URL_RE.test(entry)) {
      located += 1
      continue
    }
    if (STANDARD_RE.test(entry)) {
      located += 1
      continue
    }
    const candidates = [
      ...[...entry.matchAll(PATH_RE)].map((m) => ({ raw: m[1], from: m[2], to: m[3] })),
      ...[...entry.matchAll(BARE_FILE_RE)].map((m) => ({ raw: m[1], from: m[2], to: m[3] })),
    ].filter((c) => c.raw && !/^\d{4}-\d{2}-\d{2}$/.test(c.raw))
    if (candidates.length > 0) {
      attempted += 1
      let failure
      let resolved = false
      for (const candidate of candidates) {
        const from = candidate.from ? Number(candidate.from) : undefined
        const to = candidate.to ? Number(candidate.to) : from
        const result = bases.length === 0
          ? { ok: true }
          : await resolveCandidate(candidate.raw, from, to, bases)
        if (result.ok) {
          resolved = true
          break
        }
        failure ??= result.reason
      }
      if (resolved) {
        located += 1
        continue
      }
      if (bad) continue
      missing.push(`${label}${failure ?? '没有可定位来源'}`)
      continue
    }
    const year = /\b(?:19|20)\d{2}\b/.test(entry)
    if (year && BOOK_RE.test(entry)) {
      located += 1
      continue
    }
    if (bad) continue
    missing.push(`${label}没有可定位来源：既不是库内文件，也不是原文链接，也没有作者或出版社与年份：${brief}`)
  }
  if (located === 0 && attempted === 0)
    missing.push('参考文献段没有一条可定位来源：只有缺口说明，或者整段为空；标着「待核」「缺口」的条目只能说明缺什么，不能当来源')
  return missing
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
  missing.push(...checkTemplate(text))
  missing.push(...(await checkSources(text, { root: library.root })))
  return { ok: missing.length === 0, version: rule.version, missing }
}

/** 测试用：清掉内存里的读取记录。 */
export function forgetReads() {
  reads.clear()
}
