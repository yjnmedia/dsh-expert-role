#!/usr/bin/env node
// 库外复核人的独立入口：不在插件工具表里，不读取会话，也不调用 expert_ingest。
// 先 show 对照原文和证据作出决定，再用自己实际审阅的修订号和指纹 approve；export 只写候选区。
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import {
  approveCandidate,
  exportCandidate,
  getCandidate,
  listCandidates,
  renderCandidateDocument,
  resolveCandidateStore,
} from '../lib/experience-candidates.js'

function option(name, required = true) {
  const at = process.argv.indexOf(name)
  const value = at >= 0 ? process.argv[at + 1] : undefined
  if (required && (!value || value.startsWith('--'))) throw new Error(`缺少 ${name}`)
  return value
}

const usage = `用法（在专家库外的普通终端运行；工具与 CLI 共用插件根目录隐藏文件 .experience-candidates.local.json 的显式库→候选区名单）：
  node scripts/review-experience-candidate.mjs list [--status pending]
  node scripts/review-experience-candidate.mjs show --id exp-…
  node scripts/review-experience-candidate.mjs approve --id exp-… --expected-revision N --expected-fingerprint 64位指纹 --reviewer 姓名 --reason 具体理由
  node scripts/review-experience-candidate.mjs export --id exp-…
候选区不接受单独的环境变量或命令行根路径：请在同一份本地配置中把当前专家库显式关联到库外已批准的绝对目录。--library <专家库根>未传时用 DSH_EXPERT_ROOT，再退回用户目录下的 AIExperts。
approve 是你作为复核人的决定，不是插件模型可调用的动作；请只批准你实际看过的 rN 和指纹。`

try {
  const command = process.argv[2]
  const libraryRoot = option('--library', false) ?? process.env.DSH_EXPERT_ROOT ?? join(homedir(), 'AIExperts')
  if (process.argv.includes('--candidate-root')) throw new Error('不再支持 --candidate-root；请在工具与 CLI 共用的插件根 .experience-candidates.local.json 中显式关联专家库与候选区')
  const store = resolveCandidateStore(libraryRoot)
  if (command === 'list') {
    const rows = await listCandidates(store, { status: option('--status', false) })
    for (const row of rows) process.stdout.write(`${row.id}\t${row.status}\tr${row.revision}\t${row.fingerprint}\t${row.fields.title}\n`)
  } else if (command === 'show') {
    const record = await getCandidate(store, option('--id'))
    const document = renderCandidateDocument(record.fields)
    process.stdout.write(`候选 ${record.id}；状态 ${record.status}；当前修订 r${record.revision}\n审阅版本 r${record.revision}；内容指纹 ${record.fingerprint}\n正文 SHA-256 ${createHash('sha256').update(document).digest('hex')}\n${'-'.repeat(72)}\n${document}`)
  } else if (command === 'approve') {
    const revision = Number(option('--expected-revision'))
    const result = await approveCandidate(store, option('--id'), {
      expectedRevision: revision,
      expectedFingerprint: option('--expected-fingerprint'),
      reviewer: option('--reviewer'),
      reason: option('--reason'),
    })
    const r = result.record
    process.stdout.write(`${JSON.stringify({ id: r.id, status: r.status, revision: r.revision, unchanged: result.unchanged, reviewedRevision: r.review?.reviewedRevision, contentFingerprint: r.review?.contentFingerprint, documentSha256: r.review?.documentSha256 })}\n`)
  } else if (command === 'export') {
    const result = await exportCandidate(store, option('--id'))
    if (!result.available) {
      process.stderr.write(`${result.message} 未返回可用路径，也未重建副本。\n`)
      process.exitCode = 2
    } else {
      process.stdout.write(`${result.unchanged ? '副本仍在且可核对' : '已写独立副本'}\t${result.sha256}\t${result.file}\n`)
    }
  } else {
    process.stdout.write(`${usage}\n`)
    process.exitCode = 2
  }
} catch (error) {
  process.stderr.write(`${error?.code ? `[${error.code}] ` : ''}${error?.message ?? error}\n`)
  process.exitCode = 1
}
