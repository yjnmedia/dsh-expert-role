import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { copyFile, mkdtemp, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, parse } from 'node:path'

import {
  CANDIDATE_CONFIG_FILE,
  CANDIDATE_CONFIG_VERSION,
  approveCandidate,
  candidateConfigPath,
  exportCandidate,
  listCandidates,
  proposeCandidate,
  renderCandidateDocument,
  resolveCandidateStore,
  returnCandidate,
  reviseCandidate,
  runCandidateAction,
  submitCandidate,
} from '../lib/experience-candidates.js'
import { ExpertLibrary } from '../lib/library.js'
import { checkBeforeIngest, libraryDocs } from '../lib/research-plan.js'
import { checkGate, readRule } from '../lib/rule-gate.js'
import { ingestSource } from '../lib/ingest.js'
import { createRetriever } from '../lib/retrieval.js'
import { createToolDefinitions } from '../lib/tools.js'

const execFileAsync = promisify(execFile)
const CLI = fileURLToPath(new URL('../scripts/review-experience-candidate.mjs', import.meta.url))
const MODULE = fileURLToPath(new URL('../lib/experience-candidates.js', import.meta.url))
const RULE_BODY = '# 入库标准（测试用）\n\n正文第一条，够长就行，说明这份资料解决什么问题、依据哪些来源、能怎么复用。\n\n## 参考文献\n\n[1] demo/references/index.md:1 — 演示索引\n'

// Node's scoped permission model refuses fs.symlink unless all filesystem reads/writes are unrestricted.
// The strict harness must stay scoped, so only the Windows junction fixture falls back to the native
// directory-link command. It still creates the real junction tested below; nothing is skipped or mocked.
async function makeJunctionOrFail(target, link) {
  try {
    await symlink(target, link, 'junction')
  } catch (error) {
    if (error.code !== 'ERR_ACCESS_DENIED' || process.platform !== 'win32') throw error
    // Arguments are passed separately (no /s wrapper string) so cmd.exe's outer-quote stripping
    // cannot turn this into a syntax error. Both paths are generated under the isolated temp dir.
    const made = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'mklink', '/J', link, target], { encoding: 'utf8', windowsHide: true })
    if (made.status !== 0) throw new Error(`无法为负例创建联接：${made.stderr || made.stdout || made.error?.message}`)
  }
}

function workOrder(overrides = {}) {
  return {
    title: '阅读器长按选词触发 AI 检索的时机',
    problem: '长按选词拖动选区手柄时，AI 检索面板过早弹出，打断用户选择整段文字。',
    environment: '自有阅读器、触摸屏，支持长按选词和可拖动的选区手柄。',
    method: '手指按下后记录候选词；等待抬起事件再检查选区是否仍非空、应用是否在前台以及手势是否取消，全部通过才打开 AI 检索面板。',
    whyEffective: '把面板开启推迟到手势结束后，拖动选区手柄被识别为同一次手势，不再中途抢焦点。',
    failureConditions: '用户尚未抬手时就期望面板预览，或外部应用浮窗无法取得前台状态时不适用。',
    verificationEvidence: '隔离夹具实测：拖动选区手柄三次均未提前弹窗，抬手后选区非空才打开面板；记录 https://example.test/runs/long-press-17#pass。',
    acceptanceSource: '用户验收回复：同意按抬起后检查的结果交付；会话记录 https://example.test/records/accept-42#user-approved。',
    sourceDate: '2026-12-19',
    increment: '补充拖动选区手柄期间不得抢焦点，以及必须等待手指抬起再检查选区的边界条件。',
    outcome: 'success',
    ...overrides,
  }
}

async function writeBindings(file, bindings) {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify({ version: CANDIDATE_CONFIG_VERSION, bindings }, null, 2), 'utf8')
  return file
}

// 每次用例只使用操作系统新建的临时目录：模拟一个独立插件根，library 与候选区是兄弟目录，没有真实库路径。
async function withRoot(fn) {
  const base = await mkdtemp(join(tmpdir(), 'dsh-experience-candidate-'))
  const root = join(base, 'library')
  const candidateDir = join(base, 'candidates')
  const env = { DSH_HOME: join(base, 'dsh-home') }
  const pluginRoot = join(base, 'plugin')
  const configPath = candidateConfigPath(pluginRoot)
  assert.equal(dirname(configPath), pluginRoot)
  assert.equal(configPath.endsWith(CANDIDATE_CONFIG_FILE), true)
  assert.equal(configPath.endsWith('.experience-candidates.local.json'), true)
  await mkdir(root, { recursive: true })
  await writeBindings(configPath, [{ library: root, candidateRoot: candidateDir }])
  const store = resolveCandidateStore(root, { configPath })
  const access = { env, candidateDir, configPath, pluginRoot }
  try {
    return await fn(root, store, base, access)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}

async function rejectsCode(fn, code) {
  await assert.rejects(fn, (error) => {
    assert.equal(error.code, code)
    return true
  })
}

async function cliFailure(args, env, cli = CLI) {
  try {
    await execFileAsync(process.execPath, [cli, ...args], { env })
    assert.fail('库外复核命令应失败')
  } catch (error) {
    assert.notEqual(error.code, 0)
    return error
  }
}

test('候选区只认共享本地配置：缺失、旧环境变量、含糊或不安全映射均在落盘前拒绝', async () => {
  await withRoot(async (root, store, base, { env, candidateDir, configPath }) => {
    const bad = [undefined, '', 'relative/candidates', parse(root).root, root, join(root, '.experience-candidates'), join(root, 'nested', 'candidates'), base]
    for (const candidateRoot of bad) {
      await writeBindings(configPath, [{ library: root, candidateRoot }])
      await rejectsCode(async () => resolveCandidateStore(root, { configPath }), 'CANDIDATE_STORE_UNAVAILABLE')
    }
    const junction = join(base, 'alias-to-library')
    await makeJunctionOrFail(root, junction)
    await writeBindings(configPath, [{ library: root, candidateRoot: join(junction, 'records') }])
    await rejectsCode(async () => resolveCandidateStore(root, { configPath }), 'CANDIDATE_STORE_UNAVAILABLE')

    const malformed = [
      '{broken',
      '[]',
      JSON.stringify({ version: 99, bindings: [{ library: root, candidateRoot: candidateDir }] }),
      JSON.stringify({ version: 1, bindings: [] }),
      JSON.stringify({ version: 1, bindings: [{ library: 'relative/library', candidateRoot: candidateDir }] }),
      JSON.stringify({ version: 1, bindings: [{ library: join(base, 'other-library'), candidateRoot: candidateDir }] }),
      JSON.stringify({ version: 1, bindings: [{ library: root, candidateRoot: candidateDir, fallback: candidateDir }] }),
      JSON.stringify({ version: 1, bindings: [{ library: root, candidateRoot: candidateDir }], extra: true }),
    ]
    for (const text of malformed) {
      await writeFile(configPath, text, 'utf8')
      await rejectsCode(async () => resolveCandidateStore(root, { configPath }), 'CANDIDATE_STORE_UNAVAILABLE')
    }

    // 旧的单独候选区环境变量不参与定位：没有共享名单时仍拒绝且不创建目录。
    await rm(configPath, { force: true })
    const legacyOnly = { DSH_HOME: env.DSH_HOME, DSH_EXPERIENCE_CANDIDATE_ROOT: candidateDir }
    await rejectsCode(async () => resolveCandidateStore(root), 'CANDIDATE_STORE_UNAVAILABLE')
    await rejectsCode(() => runCandidateAction(root, 'propose', { fields: workOrder() }, { configPath }), 'CANDIDATE_STORE_UNAVAILABLE')
    await rejectsCode(() => runCandidateAction(root, 'list', {}, { configPath }), 'CANDIDATE_STORE_UNAVAILABLE')
    await assert.rejects(() => stat(store.root), { code: 'ENOENT' })
    await assert.rejects(() => stat(candidateDir), { code: 'ENOENT' })
    assert.deepEqual(await readdir(root), [])
    assert.ok(store.root.startsWith(base))
    assert.equal(store.root.startsWith(root), false)
  })
})

test('只收可核工作单：无效内容不创建候选区；失败经验必须留可定位记录', async () => {
  await withRoot(async (root, store) => {
    await rejectsCode(() => proposeCandidate(store, workOrder({ increment: '无增量' })), 'CANDIDATE_INVALID')
    await rejectsCode(() => proposeCandidate(store, workOrder({ method: `${workOrder().method} 配置 api_key=sk-1234567890abcdefghij` })), 'CANDIDATE_INVALID')
    await rejectsCode(() => proposeCandidate(store, workOrder({ method: `${workOrder().method} 联系用户手机 13800138000` })), 'CANDIDATE_INVALID')
    await rejectsCode(() => proposeCandidate(store, workOrder({ problem: '本次会话刚测了一次，临时流水如下：打开面板失败。' })), 'CANDIDATE_INVALID')
    await rejectsCode(() => proposeCandidate(store, workOrder({ acceptanceSource: '助手自己认为已完成，用户没有回复' })), 'CANDIDATE_INVALID')
    await rejectsCode(() => proposeCandidate(store, workOrder({ acceptanceSource: '用户已确认，但只写一句口头转述' })), 'CANDIDATE_INVALID')
    await rejectsCode(() => proposeCandidate(store, workOrder({ outcome: 'failure' })), 'CANDIDATE_INVALID')
    await rejectsCode(() => proposeCandidate(store, workOrder({ outcome: 'failure', failureRecord: '试过但失败了，没有留存记录' })), 'CANDIDATE_INVALID')
    await rejectsCode(() => proposeCandidate(store, workOrder({ sourceDate: '2026-02-30' })), 'CANDIDATE_INVALID')
    assert.equal((await listCandidates(store)).length, 0)
    await assert.rejects(() => stat(store.root), { code: 'ENOENT' })
    assert.deepEqual(await readdir(root), [])
    const failure = await proposeCandidate(store, workOrder({
      outcome: 'failure',
      failureRecord: '失败复现记录：等待抬起后仍未取消旧面板，见 E:\\research\\failures\\run-12.log:44',
    }))
    assert.equal(failure.record.fields.outcome, 'failure')
    assert.equal((await readdir(root)).length, 0)
  })
})

test('完整生命周期：重试不重复、退回须实质修订；批准绑定审阅版本，变更理由/指纹均被拒', async () => {
  await withRoot(async (root, store, base, { configPath }) => {
    const first = await proposeCandidate(store, workOrder(), { sessionId: 'model-session' })
    const again = await proposeCandidate(store, workOrder())
    assert.equal(first.deduplicated, false)
    assert.equal(again.deduplicated, true)
    assert.equal(again.record.id, first.record.id)
    let record = first.record
    assert.equal(record.status, 'draft')
    assert.equal(record.revision, 1)
    assert.deepEqual(record.history.map((event) => event.action), ['proposed'])

    record = (await reviseCandidate(store, record.id, { title: '阅读器选区手柄拖动结束后再触发 AI 检索' }, { expectedRevision: 1, reason: '标题改成结论' })).record
    assert.equal(record.status, 'draft')
    assert.equal(record.revision, 2)
    const retryRevise = await reviseCandidate(store, record.id, { title: '阅读器选区手柄拖动结束后再触发 AI 检索' }, { expectedRevision: 1 })
    assert.equal(retryRevise.unchanged, true)
    assert.equal(retryRevise.record.revision, 2)
    await rejectsCode(() => reviseCandidate(store, record.id, { problem: '一段全新的具体问题描述用于制造冲突' }, { expectedRevision: 1 }), 'CANDIDATE_STALE')

    record = (await submitCandidate(store, record.id)).record
    assert.equal(record.status, 'pending')
    assert.equal(record.revision, 3)
    assert.equal((await submitCandidate(store, record.id)).unchanged, true)
    await rejectsCode(() => reviseCandidate(store, record.id, { title: '待审时不应被改写的新标题' }, { expectedRevision: 3 }), 'CANDIDATE_LOCKED')
    await rejectsCode(() => exportCandidate(store, record.id), 'CANDIDATE_NOT_APPROVED')

    record = (await returnCandidate(store, record.id, '请补充抬手事件的实测对照')).record
    assert.equal(record.status, 'returned')
    await rejectsCode(() => submitCandidate(store, record.id), 'CANDIDATE_NEEDS_REVISION')
    await rejectsCode(() => reviseCandidate(store, record.id, { title: '阅读器选区手柄拖动结束后再触发 AI 检索' }, { expectedRevision: 4 }), 'CANDIDATE_UNCHANGED')
    record = (await reviseCandidate(store, record.id, { failureConditions: `${record.fields.failureConditions} 另需明确测试设备不覆盖触控笔。` }, { expectedRevision: 4, reason: '补实测范围' })).record
    assert.equal(record.status, 'draft')
    record = (await submitCandidate(store, record.id)).record
    assert.equal(record.status, 'pending')
    assert.equal(record.revision, 6)

    await rejectsCode(() => runCandidateAction(root, 'approve', { id: record.id }, { configPath }), 'CANDIDATE_INVALID')
    const approval = { expectedRevision: 6, expectedFingerprint: record.fingerprint, reviewer: '独立复核员', reason: '核对工作单字段、测试证据与用户验收原文，可交人工登记。' }
    const oldFingerprint = record.fingerprint
    await rejectsCode(() => approveCandidate(store, record.id, { ...approval, expectedRevision: 5 }), 'CANDIDATE_STALE')
    await rejectsCode(() => approveCandidate(store, record.id, { ...approval, expectedFingerprint: '0'.repeat(64) }), 'CANDIDATE_STALE')
    await rejectsCode(() => approveCandidate(store, record.id, { reviewer: approval.reviewer, reason: approval.reason }), 'CANDIDATE_INVALID')
    assert.equal((await listCandidates(store))[0].status, 'pending')
    record = (await approveCandidate(store, record.id, approval)).record
    assert.equal(record.status, 'approved')
    assert.equal(record.review.reviewer, '独立复核员')
    assert.equal(record.review.reviewedRevision, 6)
    assert.equal(record.review.reviewRecordRevision, 7)
    assert.equal(record.review.contentFingerprint, oldFingerprint)
    assert.match(record.review.documentSha256, /^[0-9a-f]{64}$/)
    assert.equal((await approveCandidate(store, record.id, approval)).unchanged, true)
    await rejectsCode(() => approveCandidate(store, record.id, { ...approval, reason: '同一版本换一段批准理由。' }), 'CANDIDATE_LOCKED')
    await rejectsCode(() => approveCandidate(store, record.id, { ...approval, expectedRevision: 7 }), 'CANDIDATE_LOCKED')
    await rejectsCode(() => reviseCandidate(store, record.id, { increment: '批准后不得暗改内容' }, { expectedRevision: record.revision }), 'CANDIDATE_LOCKED')
    await rejectsCode(() => returnCandidate(store, record.id, '批准后不能退回修改'), 'CANDIDATE_NOT_PENDING')

    const exported = await exportCandidate(store, record.id)
    record = exported.record
    assert.equal(record.status, 'exported')
    assert.equal(exported.available, true)
    assert.ok(exported.file.startsWith(store.exportsDir))
    const doc = await readFile(exported.file, 'utf8')
    assert.equal(doc, renderCandidateDocument(record.fields))
    assert.match(doc, /^# 阅读器选区手柄拖动结束后再触发 AI 检索/m)
    assert.match(doc, /## 适用范围与关键结论[\s\S]+## 方法或查阅表[\s\S]+## 可复用模板或案例[\s\S]+## 已知限制[\s\S]+## 参考文献/)
    const retryExport = await exportCandidate(store, record.id)
    assert.equal(retryExport.unchanged, true)
    assert.equal(retryExport.available, true)
    assert.equal(retryExport.file, exported.file)
    assert.equal(retryExport.sha256, record.review.documentSha256)
    assert.equal((await listCandidates(store)).length, 1)
    assert.deepEqual(record.history.map((event) => event.action), ['proposed', 'revised', 'submitted', 'returned', 'revised', 'submitted', 'approved', 'exported'])
    assert.equal(record.history[0].sessionId, 'model-session')
  })
})

test('并发重试同一工作单只落一条；退回同理由重复调用不追加假记录', async () => {
  await withRoot(async (root, store) => {
    const results = await Promise.all(Array.from({ length: 8 }, () => proposeCandidate(store, workOrder())))
    assert.equal(new Set(results.map((item) => item.record.id)).size, 1)
    assert.equal(results.filter((item) => !item.deduplicated).length, 1)
    assert.equal((await readdir(store.recordsDir)).length, 1)
    const id = results[0].record.id
    const pending = (await submitCandidate(store, id)).record
    await returnCandidate(store, id, '原因不够清楚请补充原文')
    const retry = await returnCandidate(store, id, '原因不够清楚请补充原文')
    assert.equal(retry.unchanged, true)
    assert.equal(retry.record.revision, pending.revision + 1)
    assert.equal(retry.record.history.filter((event) => event.action === 'returned').length, 1)
  })
})

test('公开工具不暴露批准；无独立配置时拒绝；配置后只写外部候选区并保留来源会话', async () => {
  await withRoot(async (root, store, base, { env, candidateDir, configPath }) => {
    const tools = createToolDefinitions({ root }, { env, configPath })
    const matches = tools.filter((tool) => tool.name === 'expert_experience_candidate')
    assert.equal(matches.length, 1)
    const tool = matches[0]
    assert.deepEqual(tool.parameters.properties.action.enum, ['propose', 'list', 'get', 'revise', 'return', 'submit', 'export'])
    assert.equal(tool.parameters.properties.action.enum.includes('approve'), false)
    assert.equal(tool.output.schema.properties.unavailable.type, 'boolean')
    assert.match(tool.description, /\.experience-candidates\.local\.json/)
    assert.doesNotMatch(tool.description, /DSH_EXPERIENCE_CANDIDATE_ROOT/)
    assert.match(tool.description, /搬运后不重建|搬走后重试不重建/)
    const created = await tool.execute({ action: 'propose', fields: workOrder() }, { agent: { session: { id: 'session-from-agent' } } })
    assert.match(created.text, /已保存经验候选（不是入库）/)
    assert.match(created.text, /\[草稿\] r1/)
    assert.equal((await listCandidates(store))[0].history[0].sessionId, 'session-from-agent')
    const again = await tool.execute({ action: 'propose', fields: workOrder() }, { sessionId: 'other-session' })
    assert.match(again.text, /已有相同候选，未重复创建/)
    const listed = await tool.execute({ action: 'list', status: 'pending' }, {})
    assert.match(listed.text, /没有「待审核」的经验候选/)
    const id = (await listCandidates(store))[0].id
    await rejectsCode(() => tool.execute({ action: 'approve', id }, {}), 'CANDIDATE_INVALID')
    assert.equal((await listCandidates(store))[0].status, 'draft')
    assert.deepEqual(await readdir(root), [])

    // 即使进程里还残留旧候选区环境变量，只要共享配置没关联这个库，工具仍拒绝访问。
    const noStore = createToolDefinitions({ root }, { env: { DSH_HOME: join(base, 'missing-home'), DSH_EXPERIENCE_CANDIDATE_ROOT: candidateDir }, configPath: join(base, 'missing-plugin', CANDIDATE_CONFIG_FILE) }).find((entry) => entry.name === 'expert_experience_candidate')
    const refused = await noStore.execute({ action: 'propose', fields: workOrder({ title: '另一份不应落盘的草稿' }) }, {})
    assert.equal(refused.unavailable, true)
    assert.match(refused.text, /未找到独立经验候选区的本地配置/)
    assert.match(refused.text, /未读写候选数据，也未创建目录/)
    assert.equal((await listCandidates(store)).length, 1)
  })
})

test('库外复核 CLI：显示审阅版本，错版不批准；导出副本搬走后重试不重建也不报可用路径', async () => {
  await withRoot(async (root, store, base, { env: sharedEnv, pluginRoot }) => {
    const first = await proposeCandidate(store, workOrder())
    const id = first.record.id
    const pending = (await submitCandidate(store, id)).record
    const env = { ...process.env, DSH_HOME: sharedEnv.DSH_HOME, DSH_EXPERT_ROOT: root }
    delete env.DSH_EXPERIENCE_CANDIDATE_ROOT
    // The CLI resolves its config from its own module location. Copy the real CLI and module into this
    // test's plugin fixture so the child process cannot see or depend on the developer tree's local config.
    await mkdir(join(pluginRoot, 'lib'), { recursive: true })
    await mkdir(join(pluginRoot, 'scripts'), { recursive: true })
    await copyFile(MODULE, join(pluginRoot, 'lib', 'experience-candidates.js'))
    const fixtureCli = join(pluginRoot, 'scripts', 'review-experience-candidate.mjs')
    await copyFile(CLI, fixtureCli)
    const listed = await execFileAsync(process.execPath, [fixtureCli, 'list', '--status', 'pending'], { env })
    assert.match(listed.stdout, new RegExp(`${id}\\tpending\\tr${pending.revision}\\t${pending.fingerprint}`))
    const shown = await execFileAsync(process.execPath, [fixtureCli, 'show', '--id', id], { env })
    assert.match(shown.stdout, new RegExp(`审阅版本 r${pending.revision}；内容指纹 ${pending.fingerprint}`))
    assert.match(shown.stdout, /## 参考文献/)

    const rejectedFlag = await cliFailure(['list', '--candidate-root', store.root], env, fixtureCli)
    assert.match(rejectedFlag.stderr, /不再支持 --candidate-root/)
    const wrong = await cliFailure(['approve', '--id', id, '--expected-revision', String(pending.revision - 1), '--expected-fingerprint', pending.fingerprint, '--reviewer', '独立复核员', '--reason', '只核对实际看过的版本，不批准错版。'], env, fixtureCli)
    assert.match(wrong.stderr, /CANDIDATE_STALE/)
    assert.equal((await listCandidates(store))[0].status, 'pending')
    const approved = await execFileAsync(process.execPath, [fixtureCli, 'approve', '--id', id, '--expected-revision', String(pending.revision), '--expected-fingerprint', pending.fingerprint, '--reviewer', '独立复核员', '--reason', '对照候选原文、证据位置和验收出处后，批准本版本供人工登记。'], { env })
    const receipt = JSON.parse(approved.stdout)
    assert.equal(receipt.status, 'approved')
    assert.equal(receipt.reviewedRevision, pending.revision)
    assert.equal(receipt.unchanged, false)
    const exported = await exportCandidate(store, id)
    assert.equal(exported.available, true)
    const exportedRevision = (await listCandidates(store))[0].revision
    assert.equal(exportedRevision, receipt.revision + 1)
    const moved = join(base, 'moved-by-ingest.md')
    await rename(exported.file, moved)
    const retry = await exportCandidate(store, id)
    assert.equal(retry.unchanged, true)
    assert.equal(retry.available, false)
    assert.equal(retry.file, null)
    assert.equal(retry.reason, 'MOVED_OR_REMOVED')
    await assert.rejects(() => stat(exported.file), { code: 'ENOENT' })
    assert.equal(await readFile(moved, 'utf8'), renderCandidateDocument(pending.fields))
    const viaCli = await cliFailure(['export', '--id', id], env, fixtureCli)
    assert.match(viaCli.stderr, /MOVED_OR_REMOVED|已不在导出区/)
    assert.equal(viaCli.stdout, '')
    const tool = createToolDefinitions({ root }, { env: sharedEnv, configPath: candidateConfigPath(pluginRoot) }).find((entry) => entry.name === 'expert_experience_candidate')
    const viaTool = await tool.execute({ action: 'export', id }, {})
    assert.match(viaTool.text, /已不在导出区|没有返回可用的副本路径/)
    assert.equal(viaTool.text.includes(moved), false)
    assert.equal(viaTool.text.includes(exported.file), false)
    const got = await tool.execute({ action: 'get', id }, {})
    assert.match(got.text, /批准当时审阅的 r2（记录转为 r3）/)
    assert.equal(got.text.includes(moved), false)
    assert.equal((await listCandidates(store))[0].revision, exportedRevision)
    await assert.rejects(() => stat(exported.file), { code: 'ENOENT' })
  })
})

test('隔离实际查询：同标题及正文词在待审与仅导出时不可见；登记后原词和改述命中并引用原行', async () => {
  await withRoot(async (root, store, base) => {
    const library = new ExpertLibrary(root)
    const demo = join(root, 'demo')
    await mkdir(join(demo, 'references'), { recursive: true })
    await mkdir(join(root, '08-专业技术', 'expert-library', 'references'), { recursive: true })
    await writeFile(join(root, '08-专业技术', 'expert-library', 'references', 'kb-content-admission-standard.md'), RULE_BODY, 'utf8')
    await writeFile(join(demo, 'manifest.json'), JSON.stringify({ id: 'demo', title: '阅读器专家', description: '隔离夹具专家', topics: [{ id: 'ai', title: 'AI 检索', whenToUse: '调整选词检索时', files: [] }] }), 'utf8')
    await writeFile(join(demo, 'SKILL.md'), '---\nname: expert-demo\ndescription: 隔离夹具专家\n---\n\n正文\n', 'utf8')
    await writeFile(join(demo, 'references', 'index.md'), '# 阅读器专家 · 资料索引\n\n', 'utf8')
    await mkdir(join(root, 'evidence'), { recursive: true })
    await writeFile(join(root, 'evidence', 'verification.txt'), '夹具实测：抬手后打开面板。\n', 'utf8')
    await writeFile(join(root, 'evidence', 'user-acceptance.txt'), '用户明确验收：同意交付。\n', 'utf8')
    const evidence = join(root, 'evidence', 'verification.txt')
    const acceptance = join(root, 'evidence', 'user-acceptance.txt')
    const order = workOrder({
      verificationEvidence: `夹具实测：拖动选区手柄三次未提前弹窗，抬手后打开面板。记录：${evidence}:1`,
      acceptanceSource: `用户验收原文明确表示同意交付，记录：${acceptance}:1`,
    })
    const { record } = await proposeCandidate(store, order)
    assert.equal((await libraryDocs(root)).some((doc) => doc.rel.includes('.experience-candidates') || doc.rel.includes('candidates')), false)
    await submitCandidate(store, record.id)
    const cachePath = join(base, 'docindex-isolated.json')
    const makeRetriever = async () => createRetriever({ library, experts: await library.listExperts({ trace: [] }), cachePath, baseDir: join(base, 'absent-offline-model') })
    let retriever = await makeRetriever()
    assert.equal(retriever.mode, 'lexical')
    const hooks = { retrieve: async (query, options = {}) => retriever.retrieve(query, { k: options.k ?? 5, useGroups: false, onlyExperts: options.expert ? [options.expert] : null }) }
    const tools = createToolDefinitions(library, hooks)
    const lookup = tools.find((tool) => tool.name === 'lookup_expert_knowledge')
    const find = tools.find((tool) => tool.name === 'expert_find')
    const session = { agent: { session: { id: 'read-only-isolated-tool-check' } } }
    const pendingQuery = '凤梨羽毛海盐焦糖薄荷'
    const sameTitleQuery = order.title
    const bodyTermsQuery = '拖动选区手柄 过早弹出 AI 检索面板'
    const paraphraseQuery = '触摸屏上手拖选区时检索浮层总是过早拦截，怎样等松手后再判断是否显示面板'
    const assertNotInLibraryYet = async (stage) => {
      for (const query of [sameTitleQuery, bodyTermsQuery]) {
        const result = await lookup.execute({ query }, session)
        // count 是专家/技能分组数，不是资料命中数；夹具专家本身可被推荐。这里证明候选资料不出现。
        assert.equal(result.text.includes(record.id), false, `${stage}不应泄露候选编号`)
        assert.equal(result.text.includes('长按选词触发'), false, `${stage}不应泄露候选标题`)
        assert.equal(result.text.includes('long-press-ai-aft'), false, `${stage}不应泄露候选文件名`)
        assert.equal(result.text.includes('拖动选区手柄'), false, `${stage}不应泄露正文证据：${result.text}`)
      }
      assert.equal(retriever.docs.length, 0, `${stage}检索器不应载入候选或导出区文档`)
    }
    const pendingLookup = await lookup.execute({ query: pendingQuery }, session)
    assert.equal(pendingLookup.count, 0)
    assert.equal(pendingLookup.missing, true)
    assert.equal(pendingLookup.text.includes(record.id), false)
    assert.equal(retriever.docs.length, 0)
    await assertNotInLibraryYet('待审核')

    const approval = { expectedRevision: 2, expectedFingerprint: (await listCandidates(store))[0].fingerprint, reviewer: '独立复核员', reason: '核对字段、原文证据和用户验收，只批准此待审版本。' }
    assert.equal(approval.expectedRevision, (await listCandidates(store))[0].revision)
    await approveCandidate(store, record.id, approval)
    const exported = await exportCandidate(store, record.id)
    const copyBefore = await readFile(exported.file, 'utf8')
    const recordBefore = await readFile(join(store.recordsDir, `${record.id}.json`), 'utf8')
    retriever = await makeRetriever()
    assert.equal(retriever.docs.length, 0)
    await assertNotInLibraryYet('已批准且已导出、但尚未人工登记')
    const exportedLookup = await lookup.execute({ query: order.title }, session)
    assert.equal(exportedLookup.text.includes(exported.file), false)
    assert.equal(exportedLookup.text.includes(order.title), false)
    assert.equal(exportedLookup.text.includes('long-press-ai-aft'), false)
    assert.equal(exportedLookup.text.includes(record.id), false)

    const rule = await readRule(library)
    const gate = { ruleReadId: rule.id, review: '本资料给出阅读器长按选词的抬手指检查条件、实测证据与验收原文，可迁移到同类触摸式选词交互，补足面板误弹的边界。' }
    const checked = await checkGate(library, gate, copyBefore)
    assert.equal(checked.ok, true, checked.missing.join('\n'))
    assert.equal((await checkBeforeIngest(root, 'candidate-e2e', { title: order.title, summary: order.problem, increment: order.increment })).ready, true)
    const ingested = await ingestSource(library, {
      expert: 'demo', source: exported.file, title: order.title,
      useWhen: '长按选词或拖动选区手柄时怀疑 AI 面板误弹，需要确定触发时机。',
      summary: '抬手后再检查选区并打开 AI 检索面板，避免拖动选区时抢焦点。',
      slug: 'long-press-ai-aft', gate,
    })
    assert.ok(ingested.path.endsWith('references/long-press-ai-aft.md'))
    const manifest = JSON.parse(await readFile(join(demo, 'manifest.json'), 'utf8'))
    const index = await readFile(join(demo, 'references', 'index.md'), 'utf8')
    assert.equal(manifest.titles[ingested.path], order.title)
    assert.match(index, /long-press-ai-aft\.md/)
    const registered = await libraryDocs(root)
    assert.equal(registered.some((doc) => doc.rel.includes('.experience-candidates') || doc.rel.includes('candidates')), false)
    assert.equal(registered.some((doc) => doc.rel === 'demo/references/long-press-ai-aft.md'), true)

    // 登记完成后重建只读检索实例，不打桩 retrieve；调用实际暴露的 lookup，按它返回的路径读回原件。
    retriever = await makeRetriever()
    assert.equal(retriever.mode, 'lexical')
    const originalLines = copyBefore.split('\n')
    const evidenceLineIndex = originalLines.findIndex((line) => line.startsWith('- 验证证据：'))
    assert.ok(evidenceLineIndex >= 0, '已批原文应有验证证据行')
    const originalEvidenceLine = originalLines[evidenceLineIndex]
    assert.match(originalEvidenceLine, /拖动选区手柄三次未提前弹窗，抬手后打开面板/)
    for (const [kind, query] of [['原词·完整标题', sameTitleQuery], ['原词·正文关键词', bodyTermsQuery], ['改述问法', paraphraseQuery]]) {
      const positive = await lookup.execute({ query }, session)
      assert.ok(positive.count > 0, `${kind}应能找回：${positive.text}`)
      assert.match(positive.text, /long-press-ai-aft\.md/, `${kind}：${positive.text}`)
      const returnedLine = positive.text.split('\n').find((line) => line.trim().startsWith('读 ') && line.includes('long-press-ai-aft.md'))
      assert.ok(returnedLine, `${kind}：${positive.text}`)
      const returnedPath = returnedLine.trim().slice(2)
      assert.equal(returnedPath.replaceAll('\\', '/').toLowerCase(), ingested.absolute.replaceAll('\\', '/').toLowerCase(), kind)
      // lookup 返回路径；调用方沿该路径读原件，核对引用行号、原文与批准副本一致。
      const returnedText = await readFile(returnedPath, 'utf8')
      assert.equal(returnedText, copyBefore, `${kind}读回文件应与已批导出副本逐字相同`)
      const returnedLines = returnedText.split('\n')
      assert.equal(returnedLines[evidenceLineIndex], originalEvidenceLine, `${kind}引用行必须对应原文`)
    }
    const unrelated = await find.execute({ query: '量子拓扑绝缘体超导磁通' }, session)
    assert.equal(unrelated.missing, true)
    assert.match(unrelated.text, /未达直出线/)
    assert.match(unrelated.text, /相关度低，可能不对口/)
    const unrelatedLookup = await lookup.execute({ query: '量子拓扑绝缘体超导磁通' }, session)
    assert.equal(unrelatedLookup.missing, true)
    assert.equal(unrelatedLookup.text.includes('找到相关资料'), false)

    // 人工登记只搬走副本。原复核记录仍在，再导出不复活已登记原件，也不返回旧路径。
    assert.equal(await readFile(join(store.recordsDir, `${record.id}.json`), 'utf8'), recordBefore)
    const exportAgain = await exportCandidate(store, record.id)
    assert.equal(exportAgain.unchanged, true)
    assert.equal(exportAgain.available, false)
    assert.equal(exportAgain.file, null)
    await assert.rejects(() => stat(exported.file), { code: 'ENOENT' })
    assert.equal(await readFile(ingested.absolute, 'utf8'), copyBefore)
    assert.ok((await stat(store.root)).isDirectory())
    assert.equal(store.root.startsWith(root), false)
  })
})
