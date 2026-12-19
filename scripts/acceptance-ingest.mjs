// 真实入口验收：走插件注册的工具（expert_rule_read / expert_ingest / lookup_expert_knowledge）
// 和注册的路由（GET /expert-role/api/rule），验证入库闸门的四种拦截与一次合格入库。
// 在隔离的临时库根里跑，不动真库。运行：node scripts/acceptance-ingest.mjs
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'

const REAL = 'E:/000Dev/AIExperts'
const STAMP = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
const BASE = path.join(os.tmpdir(), `dsh-expert-role-acceptance-${STAMP}`)
const ROOT = path.join(BASE, 'lib')
const SRC = path.join(BASE, 'src')
const STANDARD_REL = '08-专业技术/expert-library/references/kb-content-admission-standard.md'

fs.rmSync(BASE, { recursive: true, force: true })
fs.mkdirSync(ROOT, { recursive: true })
fs.mkdirSync(SRC, { recursive: true })
// 只搬验收要用到的两个专家目录：guide（接收资料）与 expert-library（装入库标准）
for (const id of ['guide', '08-专业技术/expert-library']) {
  fs.cpSync(path.join(REAL, id), path.join(ROOT, id), { recursive: true })
}
process.env.DSH_EXPERT_ROOT = ROOT

const mod = await import('../lib/index.js')

const seen = { tools: [], routes: [] }
const ctx = {
  on: () => () => {},
  effect: (fn) => {
    const dispose = fn()
    return typeof dispose === 'function' ? dispose : () => {}
  },
  skills: { registerProvider: () => () => {} },
  tools: {
    register(definition) {
      seen.tools.push(definition)
      return () => {}
    },
  },
  webServer: {
    register(route) {
      seen.routes.push(route)
      return () => {}
    },
  },
  systemPrompt: { section: () => () => {} },
  logger: () => ({ info() {}, warn() {}, error() {} }),
}
mod.apply(ctx, {})

const tool = (name) => {
  const found = seen.tools.find((t) => t.name === name)
  assert.ok(found, `没有注册工具 ${name}`)
  return found
}
const exec = { agent: { session: { id: 'acceptance' } } }

function callRoute(urlPath, init = {}) {
  const route = seen.routes.find((r) => r.path === urlPath)
  assert.ok(route, `没有注册路由 ${urlPath}`)
  let status = 0
  let body = ''
  const req = {
    method: init.method ?? 'GET',
    url: urlPath,
    headers: { host: '127.0.0.1' },
    socket: { remoteAddress: '127.0.0.1' },
    on(event, fn) {
      if (event === 'data' && init.body) fn(Buffer.from(init.body))
      if (event === 'end') fn()
      return req
    },
    async *[Symbol.asyncIterator]() {
      if (init.body) yield Buffer.from(init.body)
    },
  }
  const res = {
    writeHead(code) {
      status = code
    },
    end(chunk = '') {
      body += String(chunk)
    },
    setHeader() {},
  }
  return Promise.resolve(route.handler(req, res))
    .then((payload) => (payload === undefined ? JSON.parse(body || '{}') : payload))
    .then((payload) => ({ status, payload }))
}

const source = (name, text) => {
  const file = path.join(SRC, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, 'utf8')
  return file
}

const GOOD_DOC = `# 验收探针资料：入库闸门怎么验

这份资料用于验收专家库的入库闸门：说明一次合格入库需要哪些条件、怎么从正常入口复现四种拦截、以及入库后怎么确认能被检索读回。适用对象是维护专家库的开发者，依据是入库标准与闸门源码。什么时候用：要动入库闸门、想知道合格入库需要满足哪些条件的时候。

## 适用范围与关键结论

- 一次合格入库需要三件：读标准拿到的凭据、至少 40 字的审查理由、含首段与参考文献的正文。
- 四条拦截分别对应凭据缺失、标准换版、理由过短、正文不合格。

## 方法或查阅表

1. 先读标准取凭据。
2. 再提交入库，理由写清用途、依据与复用方式。
3. 正文首段放在第一个二级标题之前，文末列参考文献。

## 可复用模板或案例

- 模板：标题＝读者会查的问题；首段＝用途、对象、内容、依据；正文四节；文末参考文献逐条可定位。
- 案例：本文件就是按这份模板写的一份验收样例。

## 已知限制

本资料是验收用的样例，结论只覆盖闸门行为，不涉及检索质量评测。

## 参考文献

- 08-专业技术/expert-library/references/kb-content-admission-standard.md:9 — 入库验收的三条要求
`

const results = []
const record = (name, detail) => {
  results.push({ name, ok: true, detail })
  console.log(`✓ ${name}${detail ? '：' + detail : ''}`)
}

async function expectReject(name, args, pattern) {
  expectReject.case = name
  try {
    await tool('expert_ingest').execute(args, exec)
  } catch (error) {
    assert.match(String(error.message), pattern, `${name}：拦下理由不对 → ${error.message}`)
    record(name, String(error.message).slice(0, 60))
    return
  }
  throw new Error(`${name}：本该被拦下，却入库成功`)
}

// ① 没读标准
await expectReject(
  '没读标准被拦下',
  { expert: 'guide', source: source('a1.md', GOOD_DOC), ruleReadId: '', review: '这份资料用来验收入库闸门，依据是入库标准与闸门源码，可以给维护者复现四种拦截。' },
  /还没读入库标准/,
)

// ② 读标准拿凭据（真实入口：GET /expert-role/api/rule）
const read = await callRoute('/expert-role/api/rule')
assert.equal(read.payload.ok, true, 'GET /api/rule 应返回 ok')
assert.ok(read.payload.id, 'GET /api/rule 应返回读取凭据 id')
assert.match(read.payload.version, /^kb-admission@[0-9a-f]{8}$/, 'GET /api/rule 应返回版本号')
record('GET /expert-role/api/rule 取到凭据', `${read.payload.version}`)

// ③ 审查理由不足 40 字
await expectReject(
  '理由太短被拦下',
  { expert: 'guide', source: source('a2.md', GOOD_DOC), ruleReadId: read.payload.id, review: '太短了' },
  /审查理由太短/,
)

// ④ 正文缺首段与参考文献
await expectReject(
  '正文不合格被拦下',
  {
    expert: 'guide',
    source: source('a3.md', '# 只有标题\n\n## 小节\n\n没有首段，也没有参考文献段。\n'),
    ruleReadId: read.payload.id,
    review: '这份资料用来验收正文结构检查，依据是入库标准第 9 行与 rule-gate.js 的结构检查函数，可以给维护者复现。',
  },
  /首段没有讲清|没有可定位的来源/,
)

// ④b 缺模板节（无「可复用模板或案例」）→ 拦下
const noTemplate = GOOD_DOC.replace(/## 可复用模板或案例[\s\S]*?(?=## 已知限制)/, '')
await expectReject(
  '缺模板节被拦下',
  {
    expert: 'guide',
    source: source('a3b.md', noTemplate),
    ruleReadId: read.payload.id,
    review: '这份资料用来验收模板缺节拦截，依据是入库标准第七行与 rule-gate.js 的模板检查，可以给维护者复现。',
  },
  /模板缺节/,
)

// ④c 正文写项目待办 → 拦下
const withTodo = GOOD_DOC.replace('## 已知限制', '## 已知限制\n\n- 待办：下一轮再补两条来源。')
await expectReject(
  '正文带项目待办被拦下',
  {
    expert: 'guide',
    source: source('a3c.md', withTodo),
    ruleReadId: read.payload.id,
    review: '这份资料用来验收项目管理词拦截，依据是入库标准第八行与 rule-gate.js 的模板检查，可以给维护者复现。',
  },
  /项目管理词/,
)

// ⑤ 标准换版后旧凭据失效
// ④d 只换了节标题、正文还留着勾选清单 → 拦下
const withTrace = GOOD_DOC.replace('## 已知限制', '## 已知限制\n\n- [x] 下一轮再补两条来源。')
await expectReject(
  '只换标题留勾选清单被拦下',
  {
    expert: 'guide',
    source: source('a3d.md', withTrace),
    ruleReadId: read.payload.id,
    review: '这份资料用来验收项目痕迹拦截，依据是入库标准第九行与 rule-gate.js 的模板检查，可以给维护者复现只换标题不换正文的情况。',
  },
  /项目痕迹/,
)

// ④e 首段没写「什么时候用」→ 拦下
const noUsage = GOOD_DOC.replace(/什么时候用：[^\n]*/, '')
await expectReject(
  '首段缺「什么时候用」被拦下',
  {
    expert: 'guide',
    source: source('a3e.md', noUsage),
    ruleReadId: read.payload.id,
    review: '这份资料用来验收「什么时候用」缺失拦截，依据是入库标准机器判定第 6 条与 rule-gate.js 的 checkUsage，可以给维护者复现。',
  },
  /什么时候用/,
)

const standardPath = path.join(ROOT, STANDARD_REL)
fs.appendFileSync(standardPath, '\n<!-- 验收：换版 --' + STAMP + ' -->\n', 'utf8')
await expectReject(
  '标准换版后旧凭据被拦下',
  { expert: 'guide', source: source('a4.md', GOOD_DOC), ruleReadId: read.payload.id, review: '这份资料用来验收换版失效，依据是入库标准与闸门源码，可以给维护者复现换版后的拦截。' },
  /已换版/,
)

// ⑥ 重读新版本后合格入库
const reread = await callRoute('/expert-role/api/rule')
assert.notEqual(reread.payload.version, read.payload.version, '换版后版本号应变化')
const okSource = source('probe-ok.md', GOOD_DOC)
const ok = await tool('expert_ingest').execute(
  {
    expert: 'guide',
    override: '验收探针讲的是入库闸门本身，固定放 guide 便于维护者复现，不跟随插件判类',
    source: okSource,
    title: '验收探针资料：入库闸门怎么验',
    slug: 'acceptance-gate-probe',
    ruleReadId: reread.payload.id,
    review: '这份资料用来验收专家库的入库闸门：四种拦截与一次合格入库都能照它复现，依据是入库标准与 rule-gate.js 源码，可给后续维护者当回归样例。',
  },
  exec,
)
assert.ok(fs.existsSync(path.join(ROOT, 'guide', 'references', 'acceptance-gate-probe.md')), '合格资料应搬进专家 references')
assert.ok(!fs.existsSync(okSource), '原文应被搬走（不留副本）')
const index = fs.readFileSync(path.join(ROOT, 'guide', 'references', 'index.md'), 'utf8')
assert.match(index, /acceptance-gate-probe/, 'index.md 应登记新资料')
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'guide', 'manifest.json'), 'utf8'))
assert.ok(JSON.stringify(manifest).includes('acceptance-gate-probe'), 'manifest 应登记新资料')
record('合格资料入库并登记', String(ok.text ?? '').split('\n')[0])

// ⑥b 长于 2000 字的合规资料也要能入库（闸门判全文，不能按判类的 2000 字截断判）
const LONG_DOC =
  GOOD_DOC.replace(
    '## 方法或查阅表',
    '## 方法或查阅表\n\n' + '逐条核对：写清条件、输入与判据，再决定是否放行。'.repeat(200),
  ) + ''
assert.ok(LONG_DOC.length > 4000, '长资料用例本身要够长')
const longSource = source('probe-long.md', LONG_DOC)
const longOk = await tool('expert_ingest').execute(
  {
    expert: 'guide',
    source: longSource,
    title: '验收探针资料：长于两千字也能入库',
    slug: 'acceptance-long-probe',
    ruleReadId: reread.payload.id,
    review: '这份资料用来验收长资料的入库闸门：参考文献在四千字之后的文末，闸门必须判全文才看得到，依据是 classify.js 与 tools.js 的读法，可给维护者当回归样例。',
  },
  exec,
)
const longPath = path.join(ROOT, 'guide', 'references', 'acceptance-long-probe.md')
assert.ok(fs.existsSync(longPath), '长资料应搬进专家 references')
const longText = fs.readFileSync(longPath, 'utf8')
assert.ok(longText.length > 4000, '搬进来的长资料不该被截断')
assert.match(longText, /## 参考文献/, '文末参考文献应完整保留')
record('长于 2000 字的合规资料能入库', `${longText.length} 字 / ${String(longOk.text ?? '').split('\n')[0]}`)

// ⑦⑧ 来源不可定位：参考文献全是「待核」、指向不存在的库内文件 → 拦下且三表不动
const crypto = await import('node:crypto')
const digest = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const manifestPath = path.join(ROOT, 'guide', 'manifest.json')
const indexPath = path.join(ROOT, 'guide', 'references', 'index.md')
const before = { manifest: digest(manifestPath), index: digest(indexPath) }
const withRefs = (refs) => GOOD_DOC.replace(/\n## 参考文献[\s\S]*$/, `\n## 参考文献\n\n${refs}\n`)
const REVIEW_OK = '这份资料用来验收入库闸门的来源检查，依据是入库标准第 9 条与 rule-gate.js 源码，可给维护者复现。'

await expectReject(
  '参考文献全是待核被拦下',
  { expert: 'guide', source: source('a5.md', withRefs('- [1] 华为开发者联盟（待核：原文没有可定位来源）')), ruleReadId: reread.payload.id, review: REVIEW_OK },
  /待核|缺口/,
)

await expectReject(
  '参考文献指向不存在的库内文件被拦下',
  { expert: 'guide', source: source('a6.md', withRefs('- 08-专业技术/expert-library/references/ghost-20261128.md:12 — 不存在')), ruleReadId: reread.payload.id, review: REVIEW_OK },
  /文件不存在/,
)

assert.equal(digest(manifestPath), before.manifest, '被拦下后 manifest.json 不应变化')
assert.equal(digest(indexPath), before.index, '被拦下后 references/index.md 不应变化')
record('两次来源拦截后三表未变', 'manifest/index sha256 一致')

// ⑨ 检索能读回
const hit = await tool('lookup_expert_knowledge').execute({ query: '入库闸门 验收探针', expert: 'guide' }, exec)
const hitText = JSON.stringify(hit)
assert.match(hitText, /acceptance-gate-probe|验收探针/, '检索应命中刚入库的资料')
record('检索读回刚入库的资料', `${hit.count ?? 0} 条`)

console.log(JSON.stringify({ root: ROOT, cases: results.length, pass: results.length }, null, 1))
// 验收用的临时库根用完即删，避免 .tmp 里攒目录；删不掉只是留垃圾，不影响结论
try {
  fs.rmSync(BASE, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
} catch (error) {
  console.log(`[warn] 临时目录没删掉（不影响结果）：${BASE}：${error.message}`)
}
