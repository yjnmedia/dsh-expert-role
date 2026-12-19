import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 经验候选区：只保管待复核的文字和审核轨迹，不是专家库资料，也不参与检索。
 * 批准只能由库外的人工复核入口记录；导出只是另写一份可登记正文，不搬原件、不调用入库。
 */
export const CANDIDATE_CONFIG_FILE = '.experience-candidates.local.json'
export const CANDIDATE_CONFIG_VERSION = 1
export const CANDIDATE_PLUGIN_ROOT = fileURLToPath(new URL('../', import.meta.url))
export const candidateConfigPath = (pluginRoot = CANDIDATE_PLUGIN_ROOT) => path.join(rootOf(pluginRoot), CANDIDATE_CONFIG_FILE)
export const CANDIDATE_STATUSES = ['draft', 'pending', 'returned', 'approved', 'exported']
export const CANDIDATE_FIELDS = [
  'title',
  'problem',
  'environment',
  'method',
  'whyEffective',
  'failureConditions',
  'verificationEvidence',
  'acceptanceSource',
  'sourceDate',
  'increment',
  'outcome',
  'failureRecord',
]

const REQUIRED_FIELDS = CANDIDATE_FIELDS.filter((name) => name !== 'failureRecord')
const MIN_LENGTH = {
  title: 4,
  problem: 6,
  environment: 4,
  method: 10,
  whyEffective: 6,
  failureConditions: 6,
  verificationEvidence: 8,
  acceptanceSource: 8,
  increment: 6,
  failureRecord: 8,
}
const FIELD_LABELS = {
  title: '标题',
  problem: '问题',
  environment: '环境',
  method: '做法',
  whyEffective: '为何有效',
  failureConditions: '失败条件',
  verificationEvidence: '验证证据',
  acceptanceSource: '用户验收出处',
  sourceDate: '出处日期',
  increment: '相对旧资料的新增',
  outcome: '结果类型',
  failureRecord: '失败记录',
}
const PLACEHOLDER = /^(?:无|没有|暂无|无新增|无增量|不适用|不清楚|未知|待补|待核|略|none|n\/a|na|null|todo|tbd|[-—/]+)$/i
const EPHEMERAL = /本次会话|本轮会话|临时流水|实时流水|今日流水|会话流水|进度账本|工作流水|\bTODO\b/i
const STATUS_LABELS = {
  draft: '草稿',
  pending: '待审核',
  returned: '已退回待修订',
  approved: '已批准供导出',
  exported: '已导出独立副本',
}

export class CandidateError extends Error {
  constructor(code, message, details = []) {
    super(message)
    this.name = 'CandidateError'
    this.code = code
    this.details = details
  }
}

const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const whitespace = (value) => String(value).replace(/\r\n?/g, '\n').trim()
const inline = (value) => whitespace(value).replace(/\s+/g, ' ')
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const SECRET_PATTERNS = [
  { label: '私钥', re: /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/ },
  { label: '访问令牌', re: /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/ },
  { label: '访问令牌', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i },
  {
    label: '密钥或口令赋值',
    re: /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd)\b\s*(?:[:=]|是)\s*["']?(?!<|your[_-]|example|xxx|\*{3})[A-Za-z0-9_./+=-]{8,}/i,
  },
  { label: '手机号或身份证件号', re: /(?<!\d)(?:1[3-9]\d{9}|[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[0-9Xx])(?!\d)/ },
]

function hasLocator(value) {
  return (
    /https?:\/\/[^\s，。；;]+/i.test(value)
    || /(?:[A-Za-z]:[\\/]|\\\\[^\\\s]+\\)[^\n，。；;]+/.test(value)
    || /(?:^|[\s`"'(（])(?:\.{0,2}[\\/])?[\w\u4e00-\u9fff.-]+(?:[\\/][\w\u4e00-\u9fff .-]+)+\.(?:md|txt|json|log|pdf|png|jpg|jpeg|zip|html?)(?::\d+(?:-\d+)?)?/i.test(value)
    || /[\w\u4e00-\u9fff.-]+\.(?:md|txt|json|log|pdf|png|jpg|jpeg|zip|html?)(?::\d+(?:-\d+)?)?/i.test(value)
    || /(?:session|会话)\s*[:：#]?\s*[A-Za-z0-9_-]{8,}/i.test(value)
    || /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.test(value)
    || /\b(?:commit|git)\s*[:：]\s*[0-9a-f]{7,40}\b/i.test(value)
  )
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

/**
 * 规整并检查工作单。验收出处和失败记录必须带可定位线索；这只是形式闸门，
 * 谁写的、是否真的经用户批准，仍由人工复核看原记录，不由模型自报决定。
 */
export function normalizeCandidateFields(raw) {
  if (!isPlainObject(raw)) {
    throw new CandidateError('CANDIDATE_INVALID', '候选字段必须是一个对象。', ['工作单缺失'])
  }
  const issues = []
  for (const key of Object.keys(raw)) {
    if (!CANDIDATE_FIELDS.includes(key)) issues.push(`不认识的字段：${key}`)
  }
  const fields = {}
  for (const name of CANDIDATE_FIELDS) {
    const value = raw[name]
    if (value === undefined || value === null || value === '') {
      if (REQUIRED_FIELDS.includes(name)) issues.push(`缺少「${FIELD_LABELS[name]}」`)
      else fields[name] = ''
      continue
    }
    if (typeof value !== 'string') {
      issues.push(`「${FIELD_LABELS[name]}」必须是文字`)
      continue
    }
    fields[name] = name === 'title' ? inline(value) : whitespace(value)
  }
  if (fields.outcome && !['success', 'failure'].includes(fields.outcome)) {
    issues.push('「结果类型」只能是 success（成功经验）或 failure（失败经验）')
  }
  if (fields.outcome === 'failure' && !fields.failureRecord) issues.push('失败经验必须提供带可核出处的「失败记录」')

  for (const [name, min] of Object.entries(MIN_LENGTH)) {
    const value = fields[name]
    if (!value || (name === 'failureRecord' && !value)) continue
    if (PLACEHOLDER.test(value)) issues.push(`「${FIELD_LABELS[name]}」不能是空泛占位，须写具体内容`)
    else if ([...value.replace(/\s+/g, '')].length < min) issues.push(`「${FIELD_LABELS[name]}」太短，至少 ${min} 个字，写清可复用的事实`)
  }
  if (fields.increment && /^(?:无增量|没有增量|无新增|没有新增|无新内容|与旧资料相同)/i.test(fields.increment)) {
    issues.push('相对旧资料没有新增的不收；请写明新增结论、条件或反例')
  }
  if (fields.sourceDate && !validDate(fields.sourceDate)) issues.push('「出处日期」须为有效日期，格式 YYYY-MM-DD')
  if (fields.acceptanceSource) {
    if (!/(?:用户|批准|同意|确认|验收|接受|认可|approved|accepted)/i.test(fields.acceptanceSource)) {
      issues.push('「用户验收出处」须指认用户明确的批准或验收，模型自报完成不算')
    }
    if (!hasLocator(fields.acceptanceSource)) {
      issues.push('「用户验收出处」须带可定位线索：原文链接、记录路径（可带行号）、会话编号或提交号')
    }
  }
  if (fields.outcome === 'failure' && fields.failureRecord && !hasLocator(fields.failureRecord)) {
    issues.push('「失败记录」须带可定位线索：原文链接、记录路径（可带行号）、会话编号或提交号')
  }

  for (const name of CANDIDATE_FIELDS) {
    const value = fields[name]
    if (!value) continue
    if (EPHEMERAL.test(value)) issues.push(`「${FIELD_LABELS[name]}」含临时流水或项目进度用语；请沉淀可复用结论，流水留在原记录`)
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.re.test(value)) issues.push(`「${FIELD_LABELS[name]}」疑似含${pattern.label}；敏感信息不收，请移除后再提报`)
    }
  }
  if (issues.length > 0) {
    throw new CandidateError('CANDIDATE_INVALID', `候选未保存，工作单需修改：\n- ${[...new Set(issues)].join('\n- ')}`, [...new Set(issues)])
  }
  return fields
}

export function fingerprintFields(fields) {
  return sha256(JSON.stringify(CANDIDATE_FIELDS.map((name) => fields[name] ?? '')))
}

const rootOf = (value) => path.resolve(value)
const stores = new WeakSet()

function within(parent, child) {
  const rel = path.relative(parent.toLowerCase(), child.toLowerCase())
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

/** 沿着还不存在的目录向上找最近的实体，挡住经符号链接/目录联接绕回专家库的路径。 */
function realProspective(target) {
  let cursor = target
  const tail = []
  while (true) {
    try {
      return path.join(realpathSync.native(cursor), ...tail.reverse())
    } catch (error) {
      const parent = path.dirname(cursor)
      if (!['ENOENT', 'ENOTDIR'].includes(error?.code) || parent === cursor) return target
      tail.push(path.basename(cursor))
      cursor = parent
    }
  }
}

const candidateUnavailable = (message) => {
  throw new CandidateError('CANDIDATE_STORE_UNAVAILABLE', `${message} 未读写候选数据，也未创建目录。`)
}

function checkedCandidateRoot(library, configured, label = '候选区') {
  if (typeof configured !== 'string' || !configured.trim()) candidateUnavailable(`${label}不能为空。`)
  if (configured.includes('\0') || !path.isAbsolute(configured.trim())) {
    candidateUnavailable(`${label}必须是专家库之外的绝对目录。`)
  }
  const root = rootOf(configured.trim())
  if (root === path.parse(root).root) candidateUnavailable(`${label}不能直接指向盘根。`)
  const realLibrary = realProspective(library)
  const realStore = realProspective(root)
  if (within(library, root) || within(root, library) || within(realLibrary, realStore) || within(realStore, realLibrary)) {
    candidateUnavailable('独立经验候选区不能位于专家库内、不能等于专家库，也不能包含专家库。')
  }
  return root
}

function candidatePathKey(value) {
  const real = realProspective(rootOf(value))
  return process.platform === 'win32' ? real.toLowerCase() : real
}

function readCandidateBindings(configPath) {
  let raw
  try {
    raw = readFileSync(configPath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      candidateUnavailable(`未找到独立经验候选区的本地配置 ${configPath}；请显式写入已批准专家库与库外候选目录的对应关系。`)
    }
    candidateUnavailable(`无法读取独立经验候选区的本地配置 ${configPath}：${error?.message ?? error}。`)
  }
  let parsed
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
  } catch (error) {
    candidateUnavailable(`独立经验候选区的本地配置 ${configPath} 不是有效 JSON：${error?.message ?? error}。`)
  }
  if (!isPlainObject(parsed)) candidateUnavailable('独立经验候选区的本地配置必须是对象。')
  const extra = Object.keys(parsed).filter((key) => !['version', 'bindings'].includes(key))
  if (extra.length) candidateUnavailable(`独立经验候选区的本地配置含不认识的字段：${extra.join('、')}。`)
  if (parsed.version !== CANDIDATE_CONFIG_VERSION) {
    candidateUnavailable(`独立经验候选区的本地配置版本必须是 ${CANDIDATE_CONFIG_VERSION}。`)
  }
  if (!Array.isArray(parsed.bindings) || parsed.bindings.length === 0) {
    candidateUnavailable('独立经验候选区的本地配置必须包含非空的 bindings 列表；不会按目录位置自动推测。')
  }
  return parsed.bindings
}

/**
 * 候选记录与导出副本只能放在专家库以外、明确配置的独立持久目录。
 * 工具与复核 CLI 共用插件根目录下的隐藏本机文件 .experience-candidates.local.json：
 * 每个已批准专家库只使用配置中与它精确匹配的候选目录。不读候选区环境变量，
 * 不从库根推导默认位置，也不自动创建目录；没配置、相对路径、盘根、重叠或配置含糊一律拒绝。
 */
export function resolveCandidateStore(libraryRoot, { configPath = candidateConfigPath() } = {}) {
  if (typeof libraryRoot !== 'string' || !libraryRoot.trim() || libraryRoot.includes('\0') || !path.isAbsolute(libraryRoot.trim())) {
    candidateUnavailable('专家库根必须是明确的绝对路径，才能核对本地候选区配置。')
  }
  const library = rootOf(libraryRoot.trim())
  if (library === path.parse(library).root) candidateUnavailable('专家库根不能直接是盘根，无法核对本地候选区配置。')
  const configFile = rootOf(configPath)
  const bindings = readCandidateBindings(configFile)
  const validated = []
  const libraryKeys = new Set()
  const candidateKeys = new Set()
  for (const [index, entry] of bindings.entries()) {
    const label = `bindings[${index}]`
    if (!isPlainObject(entry)) candidateUnavailable(`${label} 必须是包含 library 与 candidateRoot 的对象。`)
    const keys = Object.keys(entry).sort().join(',')
    if (keys !== 'candidateRoot,library') candidateUnavailable(`${label} 只能包含 library 与 candidateRoot。`)
    const configuredLibrary = entry.library
    if (typeof configuredLibrary !== 'string' || !configuredLibrary.trim() || configuredLibrary.includes('\0') || !path.isAbsolute(configuredLibrary.trim())) {
      candidateUnavailable(`${label}.library 必须是明确的专家库绝对路径。`)
    }
    const boundLibrary = rootOf(configuredLibrary.trim())
    if (boundLibrary === path.parse(boundLibrary).root) candidateUnavailable(`${label}.library 不能直接是盘根。`)
    const root = checkedCandidateRoot(boundLibrary, entry.candidateRoot, `${label}.candidateRoot `)
    const libraryKey = candidatePathKey(boundLibrary)
    const candidateKey = candidatePathKey(root)
    if (libraryKeys.has(libraryKey)) candidateUnavailable(`${label}.library 重复关联了同一个专家库。`)
    if (candidateKeys.has(candidateKey)) candidateUnavailable(`${label}.candidateRoot 被多个关联共用；每个候选区只能对应一个专家库。`)
    libraryKeys.add(libraryKey)
    candidateKeys.add(candidateKey)
    validated.push({ library: boundLibrary, libraryKey, root, candidateKey })
  }
  const key = candidatePathKey(library)
  const match = validated.find((entry) => entry.libraryKey === key)
  if (!match) {
    candidateUnavailable(`本地配置 ${configFile} 未把专家库 ${library} 显式关联到库外独立绝对目录；不会按位置或名称推测其他库。`)
  }
  const store = Object.freeze({
    libraryRoot: library,
    root: match.root,
    recordsDir: path.join(match.root, 'records'),
    exportsDir: path.join(match.root, 'exports'),
  })
  stores.add(store)
  return store
}

function checkedStore(store) {
  if (!store || typeof store !== 'object' || !stores.has(store)) {
    throw new CandidateError('CANDIDATE_STORE_UNAVAILABLE', '经验候选操作必须先经 resolveCandidateStore 取得经验证的独立存储句柄。')
  }
  return store
}

const exportRel = (id) => `exports/${id}.md`
const exportFile = (store, id) => path.join(store.exportsDir, `${id}.md`)
const recordPath = (store, id) => path.join(store.recordsDir, `${id}.json`)

const queues = new Map()
async function exclusive(store, task) {
  const key = `${store.libraryRoot.toLowerCase()}\u0000${store.root.toLowerCase()}`
  const previous = queues.get(key) ?? Promise.resolve()
  let release
  const current = new Promise((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => current)
  queues.set(key, tail)
  await previous
  try {
    return await task()
  } finally {
    release()
    if (queues.get(key) === tail) queues.delete(key)
  }
}

async function atomicReplace(file, text) {
  await mkdir(path.dirname(file), { recursive: true })
  const temp = `${file}.tmp-${randomUUID()}`
  try {
    await writeFile(temp, text, { encoding: 'utf8', flag: 'wx' })
    // Windows 上杀毒扫描或并发读取可能短暂占用目标文件；只重试可恢复的占用错误，源文件仍完整。
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temp, file)
        break
      } catch (error) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error?.code) || attempt >= 6) throw error
        await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)))
      }
    }
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

async function saveRecord(store, record) {
  await atomicReplace(recordPath(store, record.id), `${JSON.stringify(record, null, 2)}\n`)
}

function stamp(record, action, { sessionId = '', ...details } = {}) {
  record.history.push({ at: new Date().toISOString(), action, revision: record.revision, ...(sessionId ? { sessionId } : {}), ...details })
}

function assertId(id) {
  if (typeof id !== 'string' || !/^exp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) {
    throw new CandidateError('CANDIDATE_NOT_FOUND', '候选编号格式不对；用列表里的 exp-… 编号。')
  }
  return id
}

async function readRecord(store, id) {
  try {
    const value = JSON.parse(await readFile(recordPath(store, assertId(id)), 'utf8'))
    if (!isPlainObject(value) || value.id !== id || !CANDIDATE_STATUSES.includes(value.status) || !isPlainObject(value.fields)) {
      throw new Error('bad record')
    }
    return value
  } catch (error) {
    if (error instanceof CandidateError) throw error
    if (error?.code === 'ENOENT') throw new CandidateError('CANDIDATE_NOT_FOUND', `找不到候选 ${id}。`)
    throw new CandidateError('CANDIDATE_CORRUPT', `候选 ${id} 的记录读不出来，未作任何修改。`)
  }
}

async function allRecords(store) {
  let names = []
  try {
    names = await readdir(store.recordsDir)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const records = []
  for (const name of names.filter((item) => /^exp-[0-9a-f-]+\.json$/.test(item)).sort()) {
    records.push(await readRecord(store, name.slice(0, -5)))
  }
  return records.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id))
}

export async function getCandidate(store, id) {
  return readRecord(checkedStore(store), id)
}

export async function listCandidates(store, { status } = {}) {
  checkedStore(store)
  if (status && !CANDIDATE_STATUSES.includes(status)) throw new CandidateError('CANDIDATE_INVALID', '未知的候选状态。')
  const rows = await allRecords(store)
  return status ? rows.filter((row) => row.status === status) : rows
}

export async function proposeCandidate(store, rawFields, { sessionId = '' } = {}) {
  checkedStore(store)
  const fields = normalizeCandidateFields(rawFields)
  const fingerprint = fingerprintFields(fields)
  return exclusive(store, async () => {
    const existing = (await allRecords(store)).find((row) => row.fingerprint === fingerprint && row.status !== 'returned')
    if (existing) return { record: existing, deduplicated: true }
    const now = new Date().toISOString()
    const record = {
      schemaVersion: 1,
      id: `exp-${randomUUID()}`,
      status: 'draft',
      revision: 1,
      fingerprint,
      fields,
      createdAt: now,
      updatedAt: now,
      history: [],
      review: null,
      exports: [],
    }
    stamp(record, 'proposed', { sessionId })
    await saveRecord(store, record)
    return { record, deduplicated: false }
  })
}

export async function reviseCandidate(store, id, changes, { expectedRevision, reason = '', sessionId = '' } = {}) {
  checkedStore(store)
  if (!isPlainObject(changes) || Object.keys(changes).length === 0) {
    throw new CandidateError('CANDIDATE_INVALID', '修订须在 changes 里给出至少一个要改的字段。')
  }
  if (Object.keys(changes).some((key) => !CANDIDATE_FIELDS.includes(key))) {
    throw new CandidateError('CANDIDATE_INVALID', 'changes 含未知字段；只能修订工作单已列出的字段。')
  }
  return exclusive(store, async () => {
    const record = await readRecord(store, id)
    if (!['draft', 'returned'].includes(record.status)) {
      throw new CandidateError('CANDIDATE_LOCKED', `候选 ${id} 当前是「${STATUS_LABELS[record.status]}」，只有草稿或已退回的候选可修订。`)
    }
    const nextFields = normalizeCandidateFields({ ...record.fields, ...changes })
    const nextFingerprint = fingerprintFields(nextFields)
    if (nextFingerprint === record.fingerprint) {
      if (record.status === 'draft') return { record, unchanged: true }
      throw new CandidateError('CANDIDATE_UNCHANGED', '退回后内容没有实际变化；请按退回理由修订，再提交。')
    }
    if (!Number.isInteger(expectedRevision) || expectedRevision !== record.revision) {
      throw new CandidateError('CANDIDATE_STALE', `候选已更新到修订号 ${record.revision}；先重新查看，再基于最新内容修改。`)
    }
    Object.assign(record, { fields: nextFields, fingerprint: nextFingerprint, status: 'draft', updatedAt: new Date().toISOString() })
    record.revision += 1
    stamp(record, 'revised', { sessionId, changed: Object.keys(changes).sort(), ...(reason.trim() ? { reason: reason.trim() } : {}) })
    await saveRecord(store, record)
    return { record, unchanged: false }
  })
}

export async function submitCandidate(store, id, { sessionId = '' } = {}) {
  checkedStore(store)
  return exclusive(store, async () => {
    const record = await readRecord(store, id)
    if (['pending', 'approved', 'exported'].includes(record.status)) return { record, unchanged: true }
    if (record.status === 'returned') {
      throw new CandidateError('CANDIDATE_NEEDS_REVISION', '这份候选已被退回；先按理由修订，不能原样重新送审。')
    }
    record.status = 'pending'
    record.revision += 1
    record.updatedAt = new Date().toISOString()
    stamp(record, 'submitted', { sessionId })
    await saveRecord(store, record)
    return { record, unchanged: false }
  })
}

export async function returnCandidate(store, id, reason, { sessionId = '' } = {}) {
  checkedStore(store)
  const why = String(reason ?? '').trim()
  if ([...why.replace(/\s+/g, '')].length < 4) throw new CandidateError('CANDIDATE_INVALID', '退回须写清具体理由，便于修订。')
  return exclusive(store, async () => {
    const record = await readRecord(store, id)
    if (record.status === 'returned') {
      const previous = [...record.history].reverse().find((event) => event.action === 'returned')
      if (previous?.reason === why) return { record, unchanged: true }
      throw new CandidateError('CANDIDATE_NOT_PENDING', '这份候选已退回；不能覆盖上次退回理由。')
    }
    if (record.status !== 'pending') {
      throw new CandidateError('CANDIDATE_NOT_PENDING', `只有待审核的候选可退回；当前是「${STATUS_LABELS[record.status]}」。`)
    }
    record.status = 'returned'
    record.revision += 1
    record.updatedAt = new Date().toISOString()
    stamp(record, 'returned', { sessionId, reason: why })
    await saveRecord(store, record)
    return { record, unchanged: false }
  })
}

/**
 * 仅给库外复核脚本和测试调用；不注册为工具 action，也不由任何钩子自动触发。
 * 复核人必须报出自己审阅的修订号和内容指纹；批准绑定这两个值及当时正文的哈希。
 * reviewer/reason 是复核人留下的声明，身份真伪仍由实际操作和原记录核对。
 */
export async function approveCandidate(store, id, { expectedRevision, expectedFingerprint, reviewer, reason } = {}) {
  checkedStore(store)
  const who = inline(reviewer ?? '')
  const why = inline(reason ?? '')
  if (who.length < 2 || why.length < 4) throw new CandidateError('CANDIDATE_INVALID', '批准须填写复核人及具体的核对理由。')
  if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
    throw new CandidateError('CANDIDATE_INVALID', '批准须写明你实际审阅的修订号 expectedRevision。')
  }
  const reviewedFingerprint = String(expectedFingerprint ?? '').trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(reviewedFingerprint)) {
    throw new CandidateError('CANDIDATE_INVALID', '批准须附上你实际审阅正文的内容指纹 expectedFingerprint。')
  }
  return exclusive(store, async () => {
    const record = await readRecord(store, id)
    if (['approved', 'exported'].includes(record.status)) {
      const prior = record.review
      if (
        prior?.reviewer === who && prior.reason === why && prior.reviewedRevision === expectedRevision
        && prior.contentFingerprint === reviewedFingerprint
      ) return { record, unchanged: true }
      throw new CandidateError('CANDIDATE_LOCKED', '该候选已有批准记录，不能用另一组审阅版本或复核信息覆盖。')
    }
    if (record.status !== 'pending') {
      throw new CandidateError('CANDIDATE_NOT_PENDING', `只有待审核的候选可批准；当前是「${STATUS_LABELS[record.status]}」。`)
    }
    if (record.revision !== expectedRevision || record.fingerprint !== reviewedFingerprint) {
      throw new CandidateError('CANDIDATE_STALE', `复核版本不一致：当前是 r${record.revision}，内容指纹 ${record.fingerprint}；请重新查看并核对你要批准的版本。`)
    }
    const document = renderCandidateDocument(record.fields)
    const reviewedRevision = record.revision
    record.status = 'approved'
    record.revision += 1
    record.updatedAt = new Date().toISOString()
    record.review = {
      decision: 'approved',
      reviewer: who,
      reason: why,
      at: record.updatedAt,
      reviewedRevision,
      reviewRecordRevision: record.revision,
      contentFingerprint: record.fingerprint,
      documentSha256: sha256(document),
    }
    stamp(record, 'approved', { reviewer: who, reason: why, reviewedRevision, contentFingerprint: record.fingerprint, documentSha256: record.review.documentSha256 })
    await saveRecord(store, record)
    return { record, unchanged: false }
  })
}

export function renderCandidateDocument(fields) {
  const result = fields.outcome === 'failure' ? '失败经验（保留反例，避免重复踩坑）' : '成功经验（附验证与验收出处）'
  const lines = [
    `# ${inline(fields.title)}`,
    '',
    `什么时候用：读者遇到「${inline(fields.problem)}」，且处于「${inline(fields.environment)}」所述环境时，可查阅这套经过记录的做法；下文写清有效原因、验证依据和不再适用的条件。`,
    '',
    '## 适用范围与关键结论',
    '',
    `- 问题：${inline(fields.problem)}`,
    `- 环境：${inline(fields.environment)}`,
    `- 为何有效：${inline(fields.whyEffective)}`,
    '',
    '## 方法或查阅表',
    '',
    inline(fields.method),
    '',
    '## 可复用模板或案例',
    '',
    `- 结果类型：${result}`,
    `- 验证证据：${inline(fields.verificationEvidence)}`,
    `- 用户验收出处：${inline(fields.acceptanceSource)}`,
  ]
  if (fields.failureRecord) lines.push(`- 失败记录：${inline(fields.failureRecord)}`)
  lines.push(
    '',
    '## 已知限制',
    '',
    `- 失败条件：${inline(fields.failureConditions)}`,
    `- 相对旧资料新增：${inline(fields.increment)}`,
    `- 出处日期：${fields.sourceDate}`,
    '',
    '## 参考文献',
    '',
    `- [1] 验证证据：${inline(fields.verificationEvidence)}`,
    `- [2] 用户验收出处：${inline(fields.acceptanceSource)}`,
  )
  if (fields.failureRecord) lines.push(`- [3] 失败记录：${inline(fields.failureRecord)}`)
  return `${lines.join('\n')}\n`
}

async function fileText(file) {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

function approvedDocument(record) {
  const text = renderCandidateDocument(record.fields)
  const review = record.review
  if (
    review?.decision !== 'approved' || review.contentFingerprint !== record.fingerprint
    || review.documentSha256 !== sha256(text)
  ) {
    throw new CandidateError('CANDIDATE_CORRUPT', '候选正文与批准时绑定的版本不一致；拒绝导出，请重新人工复核。')
  }
  return text
}

/** 只在副本真实存在且内容哈希同时对上批准正文与导出回执时，才把它当可交付路径。 */
async function inspectExport(store, record) {
  const receipt = record.exports?.at(-1)
  if (!receipt || receipt.file !== exportRel(record.id)) {
    return { available: false, file: null, reason: 'NO_RECEIPT', message: '导出记录缺少可核对的回执；未返回路径。' }
  }
  const file = exportFile(store, record.id)
  const text = await fileText(file)
  if (text === undefined) {
    return { available: false, file: null, reason: 'MOVED_OR_REMOVED', message: '此前导出的副本已不在导出区，可能已交原入库流程搬走；候选记录保留，不重建副本。' }
  }
  if (sha256(text) !== receipt.sha256 || sha256(text) !== record.review?.documentSha256) {
    return { available: false, file: null, reason: 'CONTENT_CHANGED', message: '导出区里的文件已与批准的副本不一致，不能当作已批准版本使用；未覆盖或重建。' }
  }
  return { available: true, file, reason: '', message: '', sha256: receipt.sha256 }
}

export async function exportCandidate(store, id) {
  checkedStore(store)
  return exclusive(store, async () => {
    const record = await readRecord(store, id)
    if (record.status === 'exported') {
      const state = await inspectExport(store, record)
      return { record, unchanged: true, ...state }
    }
    if (record.status !== 'approved') {
      throw new CandidateError('CANDIDATE_NOT_APPROVED', `候选 ${id} 尚未经库外复核批准，不能导出。`)
    }
    const text = approvedDocument(record)
    const file = exportFile(store, id)
    await mkdir(store.exportsDir, { recursive: true })
    const existing = await fileText(file)
    if (existing !== undefined && existing !== text) {
      throw new CandidateError('CANDIDATE_EXPORT_CONFLICT', '导出目标已有不同内容；为保护那一份副本，本次不覆盖。')
    }
    if (existing === undefined) {
      try {
        await writeFile(file, text, { encoding: 'utf8', flag: 'wx' })
      } catch (error) {
        // EEXIST 是对手先写好的文件，绝不能当成本次临时产物删掉。
        if (error?.code !== 'EEXIST') await unlink(file).catch(() => {})
        throw error
      }
    }
    const now = new Date().toISOString()
    record.status = 'exported'
    record.revision += 1
    record.updatedAt = now
    record.exports.push({ file: exportRel(id), sha256: sha256(text), exportedAt: now })
    stamp(record, 'exported', { file: exportRel(id) })
    await saveRecord(store, record)
    return { record, file, available: true, reason: '', message: '', sha256: sha256(text), unchanged: false }
  })
}

function summaryLine(record) {
  return `${record.id} [${STATUS_LABELS[record.status]}] r${record.revision} · ${record.fields.title}`
}

export async function runCandidateAction(libraryRoot, action, args = {}, context = {}) {
  const { sessionId = '', configPath } = context
  const store = resolveCandidateStore(libraryRoot, { configPath })
  if (action === 'propose') {
    const { record, deduplicated } = await proposeCandidate(store, args.fields, { sessionId })
    return {
      text: deduplicated
        ? `已有相同候选，未重复创建：${summaryLine(record)}。\n它还不是库内资料，也未经批准。`
        : `已保存经验候选（不是入库）：${summaryLine(record)}。\n核对后可送审；批准须走库外人工复核，工具不会自动批准或登记。`,
    }
  }
  if (action === 'list') {
    const rows = await listCandidates(store, { status: args.status })
    if (rows.length === 0) return { text: args.status ? `没有「${STATUS_LABELS[args.status]}」的经验候选。` : '还没有经验候选。' }
    return { text: [`共 ${rows.length} 条经验候选（独立于专家库，不参与检索）：`, ...rows.map((row) => `- ${summaryLine(row)}`)].join('\n') }
  }
  if (action === 'get') {
    const record = await getCandidate(store, args.id)
    const lines = [summaryLine(record), `指纹：${record.fingerprint}`]
    for (const name of CANDIDATE_FIELDS) {
      if (record.fields[name]) lines.push(`${FIELD_LABELS[name]}：${record.fields[name]}`)
    }
    if (record.review) {
      lines.push(`复核记录：${record.review.reviewer} 于 ${record.review.at} 批准当时审阅的 r${record.review.reviewedRevision}（记录转为 r${record.review.reviewRecordRevision}）；批准正文 SHA-256：${record.review.documentSha256}；理由：${record.review.reason}`)
    }
    if (record.status === 'exported') {
      const state = await inspectExport(store, record)
      lines.push(state.available ? `独立副本：${state.file}（内容与批准版本一致）` : `独立副本回执：${state.message}`)
    }
    return { text: lines.join('\n') }
  }
  if (action === 'revise') {
    const { record, unchanged } = await reviseCandidate(store, args.id, args.changes, {
      expectedRevision: args.expectedRevision,
      reason: args.reason ?? '',
      sessionId,
    })
    return {
      text: unchanged
        ? `修订前后内容相同，未改动：${summaryLine(record)}。`
        : `已修订并回到草稿：${summaryLine(record)}。原痕迹保留在修订史里；需重新送审。`,
    }
  }
  if (action === 'return') {
    const { record, unchanged } = await returnCandidate(store, args.id, args.reason, { sessionId })
    return { text: unchanged ? `该退回记录已存在，未重复写入：${summaryLine(record)}。` : `已退回修订，不会入库：${summaryLine(record)}。理由已留痕。` }
  }
  if (action === 'submit') {
    const { record, unchanged } = await submitCandidate(store, args.id, { sessionId })
    return { text: `${unchanged ? '已处于该状态，未重复送审' : '已送入待审核'}：${summaryLine(record)}。\n送审不等于批准，也不等于入库。` }
  }
  if (action === 'export') {
    const { record, file, unchanged, available, message } = await exportCandidate(store, args.id)
    if (!available) return { text: `此前导出记录仍在，但${message}\n${summaryLine(record)}。没有返回可用的副本路径。` }
    return { text: `${unchanged ? '此前已导出，未重复写入；副本仍可核对' : '已另写独立副本供人工复核登记'}：${file}\n${summaryLine(record)}。导出不改专家库、不调用入库。` }
  }
  throw new CandidateError('CANDIDATE_INVALID', `未知候选动作：${String(action)}`)
}
