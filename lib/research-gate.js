// 工具调用前闸门：派分身 / 开工调研，必须先满足调研纪律。
// 机制：DSH 的 ctx.tools.guard(fn)，在策略与审批通过之后、真正执行之前调用；
// 返回 {reason} 即拒绝，理由会作为这次工具调用的结果原文回给模型。
// 为什么只拦这四个：查资料漏掉多发生在「不调工具直接写正文」，那不是工具调用，
// 得靠宿主的正文发送前钩子（至今没有）；这里能拦的是「动作」。
//
// 两档，按专家库设置 research 分（这是设置项，不是入库标准的硬条款）：
//  - serial（串行）：当前设置要求在本会话一步一步查，四个入口先拦下，理由里说明是设置所致；
//  - parallel（并行）：允许派，但本会话必须先读当前版本的入库标准。

import { tmpdir } from 'node:os'
import { resolve, sep } from 'node:path'

import { TEMPLATE_SECTIONS, currentRule } from './rule-gate.js'

/** 会「开工调研」的四个入口：DSH 自带的派发，以及本插件自己的派发与工作区。 */
export const GATED_TOOLS = new Set(['subagent', 'workflow', 'expert_dispatch', 'expert_workspace'])

/** 串行调研直接禁掉的入口。 */
export const SERIAL_BLOCKED = new Set(['subagent', 'workflow', 'expert_dispatch', 'expert_workspace'])

export const RESEARCH_READ_TTL_MS = 60 * 60 * 1000

/** 模型自己调的三个写文件工具；脚本里的 fs、bash 重定向不经过这里。 */
export const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch'])

const reads = new Map()
let latest = { version: undefined, at: 0 }

/** 会话标识：与 lib/tools.js 的 sessionIdOf 同口径（那边不能反向 import，避免循环）。 */
function sessionIdOf(exec) {
  const id =
    exec?.agent?.session?.id ?? exec?.session?.id ?? exec?.sessionId ?? exec?.agent?.sessionId
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

/** 记当前标准版本；插件初始化、每次读标准后调用。 */
export async function refreshRuleVersion(library) {
  const rule = await currentRule(library)
  noteRuleVersion(rule.version)
  return rule.version
}

/** 直接写版本（测试与已拿到版本号的调用方用）。 */
export function noteRuleVersion(version) {
  if (typeof version === 'string' && version.length > 0) latest = { version, at: Date.now() }
}

/** expert_rule_read 成功后记一笔「这个会话读过当前版本」。 */
export function noteResearchRead(sessionId, version) {
  const key = typeof sessionId === 'string' ? sessionId : ''
  if (!key) return
  reads.set(key, { version: version ?? latest.version, at: Date.now() })
}

export function researchReadOf(sessionId) {
  const rec = reads.get(typeof sessionId === 'string' ? sessionId : '')
  if (!rec) return undefined
  if (Date.now() - rec.at > RESEARCH_READ_TTL_MS) {
    reads.delete(sessionId)
    return undefined
  }
  return rec
}

function denialFor(name) {
  const rule = '08-专业技术/expert-library/references/kb-content-admission-standard.md'
  return [
    `「${name}」被拦下：本会话还没读过当前版本的入库标准。`,
    '按顺序做：① 调 expert_rule_read 读入库标准（先看有没有现成资料：lookup_expert_knowledge）；',
    '② 调研要写成资料就按四节模板写（适用范围与关键结论 / 方法或查阅表 / 可复用模板或案例 / 已知限制，参考文献可定位）；',
    '③ 走 expert_ingest 入库，别把结论留在项目 .tmp 里。',
    `规则：${rule}`,
  ].join('')
}

function serialDenialFor(name) {
  return [
    `「${name}」被拦下：当前专家库设置 research 是「串行」，要求在本会话一步一步查，所以先不放行派发。`,
    '要派分身可以，先在专家库设置里把 research 改成并行；这是设置项，随时能改。',
    '串行下按顺序做：lookup_expert_knowledge 查库 → 自己读资料或联网查 → 写成四节资料 → expert_ingest 入库。',
  ].join('')
}

/** 写文件工具的目标路径：write/edit 用 file_path，apply_patch 用 patch 里的文件头。 */
export function writeTargetOf(exec) {
  const args = exec?.arguments ?? {}
  const direct = args.file_path ?? args.path ?? args.target
  if (typeof direct === 'string' && direct.trim() !== '') return direct.trim()
  const patch = typeof args.patch === 'string' ? args.patch : ''
  const matched = patch.match(/^\*\*\* (?:Update|Add) File: (.+)$/m)
  return matched ? matched[1].trim() : ''
}

/** 这次写入的正文：write 的 content、edit 的新文本、apply_patch 的补丁全文。 */
function writeBodyOf(exec) {
  const args = exec?.arguments ?? {}
  return [args.content, args.new_string, args.patch]
    .filter((value) => typeof value === 'string')
    .join('\n')
}

const norm = (value) => resolve(String(value ?? '')).split(sep).join('/').toLowerCase()

/** 是不是项目里的临时目录（`…/.tmp/…`），系统临时目录不算——那里天天写测试样例。 */
export function insideProjectTmp(target) {
  const path = norm(target)
  if (path === '') return false
  if (path.startsWith(norm(tmpdir()) + '/')) return false
  return /(^|\/)\.tmp\//.test(path)
}

/** 内容像不像一份要入库的资料：≥1500 字、有参考文献段、至少两个模板节。 */
export function looksLikeLibraryDoc(text) {
  const body = String(text ?? '')
  if (body.replace(/\s+/g, '').length < 1500) return false
  if (!/##\s*参考文献/.test(body)) return false
  return TEMPLATE_SECTIONS.filter((section) => body.includes(section)).length >= 2
}

function writeDenialFor(target) {
  return [
    '被拦下：这份东西像一份资料，但不许只留在临时目录。',
    `目标：${target}`,
    '按顺序做：① research_plan 登记这次调研；② 边查边用 research_note 回填结论；③ 按四节模板写成资料（适用范围与关键结论 / 方法或查阅表 / 可复用模板或案例 / 已知限制，文末参考文献可定位）；④ 用 expert_ingest 入库到对应专家的 references/，三表登记。',
    '确实只是临时草稿，就改成 .txt 或写到项目文档目录。',
  ].join('\n')
}

/** 写文件闸门：只在「模型自己调写文件工具 + .md + 项目 .tmp + 内容像资料」四条同时满足时拒。 */
export function checkWrite(exec) {
  const name = exec?.name
  if (!WRITE_TOOLS.has(name)) return undefined
  const target = writeTargetOf(exec)
  if (!/\.md$/i.test(target)) return undefined
  if (!insideProjectTmp(target)) return undefined
  if (!looksLikeLibraryDoc(writeBodyOf(exec))) return undefined
  return { reason: writeDenialFor(target) }
}

/** 生成 guard。返回 undefined 放行，返回 {reason} 拒绝。 */
export function researchGuard({ researchMode = () => 'serial', writeGuard = true } = {}) {
  return (exec) => {
    const name = exec?.name
    if (writeGuard) {
      const denied = checkWrite(exec)
      if (denied) return denied
    }
    if (!GATED_TOOLS.has(name)) return undefined
    if (String(researchMode?.() ?? '') === 'serial' && SERIAL_BLOCKED.has(name)) {
      return { reason: serialDenialFor(name) }
    }
    const sessionId = sessionIdOf(exec)
    if (sessionId === undefined) return { reason: denialFor(name) }
    const rec = researchReadOf(sessionId)
    if (rec === undefined) return { reason: denialFor(name) }
    if (latest.version !== undefined && rec.version !== latest.version) return { reason: denialFor(name) }
    return undefined
  }
}

export function resetResearchGate() {
  reads.clear()
  latest = { version: undefined, at: 0 }
}
