// 客户端渲染冒烟：用假 React 真的把面板和各标签页渲染一遍，组件里任何异常都会当场失败。
// 只读、不启动服务、不碰桌面端。运行：node scripts/render-smoke.mjs [clientPath]
// 背景：0.5.2 面板空白、0.5.4 左栏被拆，都是「注册成功但渲染抛错」，只跑 apply() 拦不住。
import fs from 'node:fs'
import { buildSeq } from './panel-states.mjs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientPath = process.argv[2] || path.join(here, '..', 'lib', 'client.js')

const EN = process.env.SMOKE_EN === '1'

let definition
globalThis.window = { __ModuleLoader__: { load(def) { definition = def } }, __EXPERT_ROLE_LANG__: EN ? 'en' : 'zh' }
globalThis.fetch = async (url) => {
  const path = String(url)
  const body = path.includes('/api/settings')
    ? { mode: 'on-request', research: 'serial', lang: EN ? 'en' : 'zh', modes: [], labels: {}, researchModes: [], researchLabels: [], langs: [] }
    : { experts: [], entries: [], totals: {} }
  return { ok: true, status: 200, json: async () => body }
}
await import(pathToFileURL(clientPath).href + '?t=' + Date.now())
if (!definition) throw new Error('client bundle 没有调用 window.__ModuleLoader__.load')

// ---- 假 React：createElement 造树，useState 可被 drive 注入初值 ----
let drive = null
const React = {
  createElement(type, props, ...children) {
    // 真 React 会把 children 放进 props.children，组件才读得到；假 React 也得照做。
    const merged = props || {}
    if (children.length === 1) merged.children = children[0]
    else if (children.length > 1) merged.children = children
    return { type, props: merged, children }
  },
  Fragment: 'fragment',
  useState(initial) {
    const index = drive ? drive.i++ : -1
    const value = drive && drive.seq[index] !== undefined ? drive.seq[index] : initial
    return [value, () => {}]
  },
  useEffect() {},
  useCallback(fn) { return fn },
}

const api = definition.factory((name) => {
  if (name !== 'react') throw new Error('未知 require：' + name)
  return React
})

let page = null
let row = null
api.apply({
  effect(fn) { const d = fn(); return typeof d === 'function' ? d : () => {} },
  slots: {
    inject(name, factory) { return factory() },
    register(spec, component) {
      if (spec.name === 'main') page = component
      if (spec.name === 'sidebar.panellist') row = { spec, component }
      return () => {}
    },
  },
})
if (!page) throw new Error('没有注册主区页面')
if (!row) throw new Error('没有注册左栏入口')
if (typeof row.spec.label !== 'function' || !row.spec.label()) throw new Error('左栏入口 label() 返回空')

// ---- 真实形状的假数据 ----
const now = Date.now()
const iso = (msAgo) => new Date(now - msAgo).toISOString()
const experts = [
  {
    id: 'demo-expert', title: '演示专家', level1: '工程与交付', description: '用来渲染的假专家，覆盖主题、标题映射与订阅信息。',
    stage: '可靠', stars: '★★★☆☆', stageHint: '6 个主题 · 16 份资料 · 计划进行中 · 2 个会话用过',
    status: 'surveying', mode: 'parallel', updatedAt: iso(3600e3), sessions: 2,
    survey: {
      goal: '把演示资料整理成可检索的库', mode: 'parallel',
      steps: [{ index: 1, text: '第一批资料', done: true }, { index: 2, text: '第二批资料', done: false }],
      records: [{ step: 1, status: 'done', note: '已收 3 份', at: iso(7200e3) }],
    },
    topics: [
      { id: 't1', title: '提示词', whenToUse: '写或改提示词时', files: ['references/a.md', 'references/b.md'] },
      { id: 't2', title: '一致性', whenToUse: '角色不一致时', files: ['references/c.md'] },
    ],
    titles: { 'references/a.md': '提示词速查', 'references/b.md': '负面词', 'references/c.md': '一致性手段' },
    files: ['SKILL.md', 'manifest.json', 'survey.md', 'references/a.md', 'references/b.md', 'references/c.md'],
      gapTopics: [
        { key: '同行控件高度不一致导致布局位移', title: '同行控件高度不一致导致布局位移', count: 3, lastTs: iso(600e3), decision: null, auto: { action: 'handoff', to: 'dsh-plugin', why: '另一个专家更对口' }, needsApproval: false },
        { key: '正文行高与字号怎么配', title: '正文行高与字号怎么配', count: 1, lastTs: iso(660e3), decision: null, auto: { action: 'research', why: '库里没有相近内容' }, needsApproval: true },
        { key: '表格数字要不要右对齐', title: '表格数字要不要右对齐', count: 2, since: 0, resolved: true, lastTs: iso(600e3), decision: 'research', auto: { action: 'research', why: '库里没有相近内容' }, needsApproval: true },
        { key: '捏捏视频开场白怎么写', title: '捏捏视频开场白怎么写', count: 3, lastTs: iso(700e3), decision: null, auto: { action: 'recover', why: '已有资料「捏捏/解压玩具视频的内容设计与开场白」' }, needsApproval: true },
        { key: '按钮位置与行尾距离', title: '按钮位置与行尾距离', count: 1, since: 1, resolved: false, lastTs: iso(500e3), decision: 'research', auto: { action: 'research', why: '库里没有相近内容' }, needsApproval: true },
      ],

    maturity: {
      score: 78.4, contentScore: 73.1, usageScore: 41, sessions: 2, level: 3,
      dims: { D1: 0.92, D2: 0.7, D3: 0.66, D4: 0.8, D5: 0.4, D6: 0.5 },
      notes: {
        D1: { text: '资料基本上都在：6/6 份能找到', fix: '' },
        D2: { text: '资料分布：一共 6 份，分在 2 个主题里', fix: '补 1 个主题（每个 3 份以上）' },
        D3: { text: '每份资料写得有多细：4 份内容够厚', fix: '' },
        D4: { text: '新旧程度：平均 11 天前整理', fix: '' },
        D5: { text: '有没有人用过：2 个会话用过', fix: '在真实任务里多用一次' },
        D6: { text: '还打算查什么：2 步，完成 1 步', fix: '把计划里没做的步骤做掉' },
      },
      blockers: ['还差 8.6 分到「权威」'],
      queries: { total: 10, hit: 7, rate: 0.7, misses: ['六根手指'], text: '10 个常见问题里，有 7 个能直接找到资料' },
    },
  },
  {
    id: 'empty-expert', title: '空专家', description: '', stage: '起步', stars: '★☆☆☆☆', stageHint: '0 个主题 · 0 份资料',
    status: 'new', mode: 'serial', topics: [], titles: {}, files: [], survey: { steps: [], records: [], goal: '', mode: 'serial' },
  },
]
const trace = [
  { ts: iso(60e3), kind: 'ref_read', session: 'session-demo-a', sessionTitle: '示例会话 A', expert: 'demo-expert', path: 'references/a.md', chars: 1024 },
  { ts: iso(120e3), kind: 'subagent', session: 'session-demo-a', sessionTitle: '示例会话 A', expert: 'demo-expert', children: ['session-demo-task'] },
  { ts: iso(180e3), kind: 'ref_read', session: 'session-demo-task', sessionTitle: '演示调研', expert: 'demo-expert', path: 'references/c.md', chars: 900 },
  { ts: iso(240e3), kind: 'workspace', session: 'session-expert-demo-expert-1794790000000', sessionTitle: '演示工作区', expert: 'demo-expert' },
  { ts: iso(300e3), kind: 'skill_load', session: 'session-demo-task', sessionTitle: '演示调研', expert: 'demo-expert', chars: 661 },
  { ts: iso(360e3), kind: 'remind', session: 'session-demo-a', sessionTitle: '示例会话 A', expert: 'demo-expert', chars: 120 },
  { ts: iso(420e3), kind: 'write', expert: 'demo-expert', path: 'references/b.md', chars: 300 },
  // 子会话（subagent tool 开的盲测会话）：必须并进父会话，不能单列一条
  { ts: iso(450e3), kind: 'skill_load', session: 'session-demo-sub', sessionTitle: '你在一台 Windows 机器上做一次', sessionSubagentLabel: '测模型是否主动加载专家技能', sessionParentId: 'session-demo-a', sessionParentTitle: '示例会话 A', expert: 'demo-expert', chars: 202 },
  { ts: iso(480e3), kind: 'ref_read', session: 'session-demo-b', sessionTitle: '示例会话 B', expert: 'demo-expert', path: 'references/d.md', chars: 2048 },
  { ts: iso(540e3), kind: 'skill_load', session: 'session-demo-b', sessionTitle: '示例会话 B', expert: 'empty-expert', chars: 512 },
  { ts: iso(600e3), kind: 'miss', session: 'session-demo-a', sessionTitle: '示例会话 A', expert: 'demo-expert', query: '同行控件高度不一致导致布局位移' },
  { ts: iso(660e3), kind: 'miss', session: 'session-demo-b', sessionTitle: '示例会话 B', expert: 'demo-expert', query: '正文行高与字号怎么配' },
]
const day = (n) => new Date(now - n * 86400e3).toISOString().slice(0, 10)
const stats = {
  root: 'C:/demo/AIExperts', days: 30,
  totals: { readsThisWeek: 12, writesThisWeek: 3, readsInWindow: 40, sessions: 2, expertsUsed: 1, expertsTotal: 2, filesTotal: 6, unusedFiles: 2 },
  daily: Array.from({ length: 30 }, (_, i) => ({ day: day(29 - i), reads: i % 4, writes: i % 2 })),
  heat: Array.from({ length: 56 }, (_, i) => ({ day: day(55 - i), reads: i % 3, level: i % 3 === 0 ? 0 : (i % 3) })),
  today: { day: day(0), reads: 2 },
  perExpert: [{ id: 'demo-expert', title: '演示专家', uses: 5, lastAt: iso(60e3) }],
  perFile: [{ path: 'references/a.md', expert: 'demo-expert', title: '提示词速查', uses: 3, chars: 1024, lastAt: iso(60e3) }],
  unused: [{ path: 'references/c.md', expert: 'demo-expert', bytes: 2048, updatedAt: iso(86400e3) }],
  recent: trace.filter((e) => e.session),
}

// ---- 遍历树，把函数组件真的调一遍；任何异常都算失败 ----
const failures = []
let collected = []
function walk(node, visited) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) { node.forEach((child) => walk(child, visited)); return }
  const type = node.type
  if (typeof type === 'function') {
    if (drive && type === page) drive = Object.assign({}, drive, { i: 0 })
    let rendered
    try {
      rendered = type(node.props || {})
    } catch (error) {
      failures.push((type.name || '匿名组件') + '：' + error.message)
      return
    }
    visited.push(type.name || '匿名组件')
    textsOf(rendered, collected)
    walk(rendered, visited)
  }
  const children = node.children || (node.props && node.props.children) || []
  ;[].concat(children).forEach((child) => walk(child, visited))
}

const audit = {
  rows: [
    { ts: new Date(Date.now() - 60000).toISOString(), query: '同行控件高度不一致怎么微调', reasons: ['cross'], top: [{ expert: 'demo-expert', title: '同行控件高度不一致', rel: 'references/a', score: 0.68 }, { expert: 'ui-interaction', title: '控件与键盘', rel: 'references/b', score: 0.66 }] },
    { ts: new Date(Date.now() - 120000).toISOString(), query: '库存盘点差异要不要自动生成调整单', reasons: ['low'], top: [{ expert: 'demo-expert', title: '盘点差异与调整单', rel: 'references/c', score: 0.42 }] },
    { ts: new Date(Date.now() - 300000).toISOString(), query: '动漫少女的 SD 提示词，负面词总是不生效', reasons: [], top: [{ expert: 'ai-image', title: '提示词：结论速查', rel: 'references/d', score: 0.70 }] },
    { ts: new Date(Date.now() - 600000).toISOString(), query: '阅读器 14px 正文，行高和每行字数怎么定', reasons: [], top: [{ expert: 'reader', title: '字号与行高', rel: 'references/e', score: 0.71 }] },
    { ts: new Date(Date.now() - 900000).toISOString(), query: '游戏挂机脚本经常卡死，怎么排查', reasons: [], top: [{ expert: 'game-automation', title: 'ALAS 架构与看门狗', rel: 'references/f', score: 0.66 }] },
    { ts: new Date(Date.now() - 1200000).toISOString(), query: '商品标题怎么写才规范，平台要改字数', reasons: [], top: [{ expert: 'product', title: '平台商品命名规范', rel: 'references/g', score: 0.64 }] },
  ],
  summary: { days: 7, total: 12, risky: 2, rate: 2 / 12, byReason: { empty: 0, low: 1, close: 0, cross: 1 } },
  labels: { empty: '一份都没找到', low: '分数太低，多半库里没有', close: '前两名分差太小，容易选错', cross: '跨了专家，且分差很小' },
}

const taxonomyFixture = [
  { id: 'platform', title: '平台与运行', order: 1, count: 0, experts: [] },
  { id: 'engineering', title: '工程与交付', order: 2, count: 1, experts: [{ id: 'demo-expert', title: '演示专家' }] },
  { id: 'interface', title: '界面与体验', order: 3, count: 0, experts: [] },
  { id: 'content', title: '内容生产', order: 4, count: 0, experts: [] },
  { id: 'agent', title: '人工智能', order: 5, count: 0, experts: [] },
  { id: 'terminal', title: '终端与场景', order: 6, count: 0, experts: [] },
  { id: 'business', title: '业务与运营', order: 7, count: 0, experts: [] },
  { id: 'misc', title: '专业技术', order: 8, count: 0, experts: [] },
]

const sessionLogFixture = [
  { kind: 'category-turn', ts: '2026-11-19T04:20:00.000Z', session: 'session-expert-cat-06', cat: 6, chars: 320, tools: 3, text: '我负责终端与场景这一类，管阅读器、播放器和安卓挂机自动化三位。' },
  { kind: 'category-turn', ts: '2026-11-19T04:10:00.000Z', session: 'session-expert-cat-03', cat: 3, chars: 180, tools: 1, violations: ['missing-待办'], text: '界面与体验这一类今天没有新问题，库里答得上。' },
  { kind: 'category-turn', ts: '2026-11-19T04:02:00.000Z', session: 'session-chat-1', cat: 0, chars: 120, tools: 0, violations: ['missing-结论'], text: '普通会话里的回话，不该进「出错了」。' },
  { kind: 'category-turn', ts: '2026-11-19T04:03:00.000Z', session: 'session-expert-cat-03', cat: 3, chars: 150, tools: 1, need: true, needKind: 'spend', advice: ['补一份资料'], reason: '图标与文字基线不齐要不要补', text: '图标与文字基线不齐怎么微调，要不要补一份资料。' },
  { kind: 'category-turn', ts: '2026-11-19T04:05:00.000Z', session: 'session-expert-cat-02', cat: 2, chars: 240, tools: 2, need: true, needKind: 'spend', advice: ['补 D:\\experts-demo\\03-界面与体验\\ui-design\\references\\control-height.md，写清 32/40 两种行高的取舍', '把这条结论补进 index.md 与 manifest'], reason: '要不要我去补两份资料，会花额度', text: '插件那两份资料缺口没补上。' },
]

const outsideFixture = [
  { file: 'D:/work/notes/插件审核清单.md', session: 'session-expert-cat-02', ts: '2026-11-19T04:05:00.000Z', guess: { expert: 'demo-expert', reason: '会话里提到了它', confident: true } },
]

const dataDirFixture = {
  active: 'D:\experts-demo',
  defaultDir: 'C:\Users\someone\\.dsh\\expert-role\\experts',
  candidates: [
    { dir: 'D:\experts-demo', kind: 'pointer', experts: 13, systemDrive: false },
  ],
  source: 'default',
  overridden: false,
  pending: false,
  restartRequired: false,
}

// useState 顺序的唯一事实来源在 scripts/panel-states.mjs；
// 这里只给每个状态一个值。插队少登记会在 test/panel-states.test.js 里报错。
function seqFor(tab, expertsList, openId, catOverride, subOverride, evidenceOverride, logOverride, stateOverride) {
  return buildSeq({
    experts: expertsList,
    open: openId || null,
    trace,
    files: [],
    content: null,
    stats,
    audit,
    tab,
    sub: subOverride || '',
    evidenceTab: evidenceOverride || 'sessionLog',
    modelState: { installed: false, dir: 'D:\\experts-demo\\models\\bge-small-zh', source: 'none', job: { status: 'idle' } },
    modelBusy: false,
    researchPlans: [],
    cat: catOverride !== undefined ? catOverride : (tab === 'experts' ? '工程与交付' : ''),
    error: '',
    mode: 'on-request',
    research: 'serial',
    lang: 'zh',
    reportMode: 'turn',
    fillMode: 'ask',
    fillSteps: 2,
    fillExperts: [],
    gap: 0.2,
    cotTranslate: false,
    cotQuality: 'literal',
    modeBusy: false,
    dataDir: dataDirFixture,
    dataDirInput: dataDirFixture.active,
    adoptWorkspace: true,
    dataDirCopy: true,
    dataDirBusy: false,
    dataDirNote: '',
    dataDirDeleteOld: false,
    refreshing: false,
    fade: 1,
    updatedAt: 0,
    loading: false,
    taxonomy: taxonomyFixture,
    gapRuns: {
      ['demo-expert\u0000按钮位置与行尾距离']: {
        status: 'queued', position: 2, sessionId: 'session-expert-cat-02', startedAt: iso(60e3),
      },
      ['demo-expert\u0000正文行高与字号怎么配']: {
        status: 'done', expert: 'demo-expert', sessionId: 'session-expert-cat-03', startedAt: iso(600e3), endedAt: iso(300e3), added: 2, registered: true, topic: '正文行高与字号怎么配',
      },
    },
    sessionLog: logOverride || sessionLogFixture,
    plans: {},
    planPending: {},
    outside: outsideFixture,
    ...(stateOverride || {}),
  })
}

const tabs = [
  ['专家·概览', seqFor('experts', experts, null, '')],
  ['专家·一位', seqFor('experts', experts, 'demo-expert')],
  ['动态·总览', seqFor('records', experts, null, '')],
  ['动态·证据', seqFor('records', experts, null, '', 'evidence', 'sessionLog')],
  ['动态·调用记录', seqFor('records', experts, null, '', 'evidence', 'trace')],
  ['动态·自检', seqFor('records', experts, null, '', 'evidence', 'audit')],
  ['设置·检索与调度', seqFor('settings', experts, null, '', 'retrieval')],
  ['设置·思考翻译', seqFor('settings', experts, null, '', 'cot')],
  ['空库', seqFor('experts', [], null, '')],
]

function textsOf(node, out) {
  out = out || []
  if (node === null || node === undefined || node === false) return out
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { node.forEach((child) => textsOf(child, out)); return out }
  if (typeof node !== 'object') return out
  const children = node.children || (node.props && node.props.children)
  if (children !== undefined) textsOf(children, out)
  return out
}

for (const [name, seq] of tabs) {
  drive = { seq, i: 0 }
  const visited = []
  walk({ type: page, props: {} }, visited)
  console.log('渲染「' + name + '」：' + visited.length + ' 个组件')
  drive = null
}

// 动态页：一级就把「等你点头 / 出错了 / 刚补完」摊开；证据进二级
{
  drive = { seq: tabs[2][1], i: 0 }
  collected = []
  walk({ type: page, props: {} }, collected)
  const text = collected.map((node) => textsOf(node, [])).flat().join('\n')
  if (!text.includes('动态')) throw new Error('一级标签没有改成「动态」')
  if (!text.includes('等你点头')) throw new Error('动态页第一块不是「等你点头」')
  if (!text.includes('出错了')) throw new Error('动态页缺少「出错了」')
  if (!text.includes('刚补完')) throw new Error('动态页缺少「刚补完」')
  if (!text.includes('补了 2 份')) throw new Error('「刚补完」没有显示补了几份')
  if (!text.includes('检索没查准')) throw new Error('检索异常没有一句话指向二级')
  if (!text.includes('全部 3 条都能在这两处处理')) throw new Error('「出错了」没有说明这段能做什么')
  if (!text.includes('3 条要处理')) throw new Error('「出错了」的总数没有把检索没查准算进去')
  if (!text.includes('让它去查')) throw new Error('「出错了」没有给检索异常的处置按钮')
  if (text.includes('missing-')) throw new Error('界面上出现了 missing-xxx 这类机器名')
  if (!text.includes('让它按格式重写')) throw new Error('「出错了」没有给可执行的动作')
  if (!text.includes('照这个补')) throw new Error('待办行没有「照这个补」')
  if (!text.includes('先不管')) throw new Error('待办行没有「先不管」')
  if (!text.includes('1. 补 D:')) throw new Error('待办没有把建议清单列出来')
  if (!text.includes('写到库外的资料')) throw new Error('待办没有列出库外资料')
  if (!text.includes('插件审核清单.md')) throw new Error('库外资料没有列出文件名')
  if (!text.includes('看证据（')) throw new Error('没有「看证据」入口')
  if (!text.includes('看全部 ')) throw new Error('「还有 N 条检索没查准」旁边没有可直接点的入口')
  if (text.includes('06 终端与场景')) throw new Error('逐轮记录不该出现在一级')
  const clientSrc = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  if (clientSrc.includes('openSessionById(entry.session)')) throw new Error('日志行还在跳会话')
  drive = null
}

// 证据页：点进去才看到逐轮记录与工具次数
{
  drive = { seq: tabs[3][1], i: 0 }
  collected = []
  walk({ type: page, props: {} }, collected)
  const text = collected.map((node) => textsOf(node, [])).flat().join('\n')
  if (!text.includes('← 回到动态')) throw new Error('证据页没有返回入口')
  if (!text.includes('06 终端与场景')) throw new Error('证据页没有按大类分组')
  if (!text.includes('320 字 · 用了 3 次工具')) throw new Error('证据页没有显示字数与工具次数')

// 层间一致：一级「出错了」的数字必须等于二级「需要处理」的总数
{
  function textsOfTab(seq) {
    drive = { seq: seq, i: 0 }
    const got = []
    walk({ type: page, props: {} }, got)
    drive = null
    return got.map((node) => textsOf(node, [])).join('\n')
  }
  const l1 = textsOfTab(seqFor('records', experts, null, ''))
  const l2 = textsOfTab(seqFor('records', experts, null, '', 'evidence', 'audit'))
  const a = /(\d+) 条要处理/.exec(l1)
  const b = /需要处理（(\d+)）/.exec(l2)
  const l1Count = a ? Number(a[1]) : 0
  const l2Count = b ? Number(b[1]) : 0
  if (l1Count !== l2Count) throw new Error('一级写 ' + l1Count + ' 条、二级写 ' + l2Count + ' 条，两处口径不一致')
  if (l1.includes('没有出错') && l2Count > 0) throw new Error('一级说「没有出错」，二级却有 ' + l2Count + ' 条')
}

// 回归：只有检索没查准、没有回话不合格时，一级也必须把数字与动作列出来
{
  const cleanLog = sessionLogFixture.map((item) => Object.assign({}, item, { violations: [] }))
  drive = { seq: seqFor('records', experts, null, '', null, null, cleanLog), i: 0 }
  collected = []
  walk({ type: page, props: {} }, collected)
  const text = collected.map((node) => textsOf(node, [])).flat().join('\n')
  if (!text.includes('2 条要处理')) throw new Error('没有回话不合格时，一级的总数或动作整段没渲染')
  if (!text.includes('让它去查')) throw new Error('没有回话不合格时，一级没有给检索异常的按钮')
  if (text.includes('没有出错')) throw new Error('一级一边写「没有出错」一边又有异常')
  drive = null
}

// 自检明细：每条都要给处理办法，且不截断
{
  drive = { seq: seqFor('records', experts, null, '', 'evidence', 'audit'), i: 0 }
  collected = []
  walk({ type: page, props: {} }, collected)
  const text = collected.map((node) => textsOf(node, [])).join('\n')
  if (!text.includes('共 3 条：下面是 2 条检索没查准')) throw new Error('自检明细没有把全部条数（含回话不合格）列出来')
  if (!text.includes('让它去查')) throw new Error('自检明细的每条都没有「让它去查」')
  if (!text.includes('打算：')) throw new Error('自检明细没有给出「打算怎么做」')
  if (!text.includes('工程与交付 · 演示专家')) throw new Error('条目标题下没有写归哪一类、哪位专家')
  drive = null
}
  drive = null
}

{
  drive = { seq: tabs[1][1], i: 0 }
  collected = []
  walk({ type: page, props: {} }, collected)
  const text = collected.map((node) => textsOf(node, [])).flat().join('\n')
  if (!text.includes('← 所有大类')) throw new Error('大类里没有返回按钮')
  if (!text.includes('工程与交付')) throw new Error('大类里没有显示当前大类名')
  drive = null
}

// 设置页「资料目录」段：能看见现在用的位置，也有换目录与恢复默认两个按钮
{
  drive = { seq: seqFor('settings', experts, null, '', 'datadir'), i: 0 }
  collected = []
  walk({ type: page, props: {} }, collected)
  const text = collected.map((node) => textsOf(node, [])).flat().join('\n')
  if (!text.includes('检索与调度')) throw new Error('设置页缺少页内分段')
  if (!text.includes('资料目录')) throw new Error('设置页缺少「资料目录」块')
  if (!text.includes('默认位置：')) throw new Error('设置页没有显示默认位置')
  if (!text.includes('换到这里')) throw new Error('设置页缺少「换到这里」按钮')
  if (!text.includes('恢复默认')) throw new Error('设置页缺少「恢复默认」按钮')
  if (!text.includes('这台机器上已有的库')) throw new Error('设置页没有列出已有库')
  if (!text.includes('用这个')) throw new Error('已有库缺少「用这个」按钮')
  if (!text.includes('迁完删掉旧目录')) throw new Error('缺少「迁完删掉旧目录」勾选')
  if (!text.includes('启动时把资料目录放进左侧工作区')) throw new Error('缺少工作区自动采纳开关')
  drive = null
}

// 设置页「思考翻译」段：开关必须单独成段
{
  drive = { seq: seqFor('settings', experts, null, '', 'cot'), i: 0 }
  collected = []
  walk({ type: page, props: {} }, collected)
  const text = collected.map((node) => textsOf(node, [])).flat().join('\n')
  if (!text.includes('思考翻译')) throw new Error('设置页缺少「思考翻译」页内分段')
  if (!text.includes('思考过程翻译')) throw new Error('设置页缺少「思考过程翻译」块')
  if (!text.includes('翻译开关')) throw new Error('设置页缺少翻译开关')
  if (!text.includes('不翻')) throw new Error('翻译开关缺少「不翻」')
  if (!text.includes('翻成中文')) throw new Error('翻译开关缺少「翻成中文」')
  if (text.includes('译文风格')) throw new Error('关掉翻译时不该出现「译文风格」')
  if (text.includes('800–1200 token')) throw new Error('关掉翻译时不该出现 token 估算')
  if (text.includes('界面语言')) throw new Error('「思考翻译」段里混进了界面语言的设置')
  drive = null
}

// 设置页「思考翻译」段：打开后才出现译文风格；只解释选中的那一档，释义与花费各占一行
{
  drive = { seq: seqFor('settings', experts, null, '', 'cot', null, null, { cotTranslate: true, cotQuality: 'human' }), i: 0 }
  collected = []
  walk({ type: page, props: {} }, collected)
  const text = collected.map((node) => textsOf(node, [])).flat().join('\n')
  if (!text.includes('译文风格')) throw new Error('打开翻译后缺少译文风格')
  if (!text.includes('机器翻译')) throw new Error('译文风格缺少「机器翻译」')
  if (!text.includes('说人话（用模型）')) throw new Error('译文风格缺少「说人话（用模型）」')
  if (!text.includes('说人话（用模型）：走你已配的模型')) throw new Error('选「说人话」时没解释这一档')
  if (!text.includes('花费：大约每一千字 800–1200 token')) throw new Error('选「说人话」时没写花费')
  if (text.includes('机器翻译：走免费匿名端点')) throw new Error('选「说人话」时不该再解释机器翻译')
  if (text.includes('花费：不花 token')) throw new Error('选「说人话」时不该出现机器翻译的花费')
  drive = null
}

// 选机器翻译时，说明与花费切到机器翻译那一档
{
  drive = { seq: seqFor('settings', experts, null, '', 'cot', null, null, { cotTranslate: true, cotQuality: 'literal' }), i: 0 }
  collected = []
  walk({ type: page, props: {} }, collected)
  const text = collected.map((node) => textsOf(node, [])).flat().join('\n')
  if (!text.includes('机器翻译：走免费匿名端点')) throw new Error('选「机器翻译」时没解释这一档')
  if (!text.includes('花费：不花 token')) throw new Error('选「机器翻译」时没写花费')
  if (text.includes('说人话（用模型）：走你已配的模型')) throw new Error('选「机器翻译」时不该再解释说人话')
  if (text.includes('花费：大约每一千字')) throw new Error('选「机器翻译」时不该出现说人话的花费')
  drive = null
}

// 调用记录必须按会话分组，并把「用到的专家」写出来
{
  drive = { seq: tabs[4][1], i: 0 }
  collected = []
  walk({ type: page, props: {} }, [])
  drive = null
  const text = collected.join(' ')
  if (EN) {
    const CHROME = ['专家库', '刷新', '设置', '概况', '调用记录', '读取失败', '还没有', '位专家', '条记录', '份资料']
    const chromeHits = CHROME.filter((w) => text.includes(w))
    if (failures.length) console.error('渲染失败：' + failures.join(' ｜ '))
    if (chromeHits.length > 0) failures.push('EN：界面文案没翻干净：' + chromeHits.join('、'))
    const cjk = text.replace(/[^\u4e00-\u9fff]/g, '')
    if (false) {
      const leftovers = [...new Set(collected.filter((w) => /[\u4e00-\u9fff]/.test(w)))]
      fs.writeFileSync('.en-leftovers.txt', leftovers.join('\n'), 'utf8')
      failures.push('EN：界面里还剩 ' + cjk.length + ' 个中文字（见 .en-leftovers.txt）')
    }
  }
  // 自检页：必须给出「最近几天几次、几次可能有问题」与四类原因
  {
    drive = { seq: tabs[5][1], i: 0 }
    collected = []
    walk({ type: page, props: {} }, [])
    drive = null
    const auditText = collected.join(' ')
    if (!/查了|lookups/.test(auditText)) failures.push('自检：缺少「最近几天查了几次」汇总')
    if (!/可能有问题|may be off/.test(auditText)) failures.push('自检：缺少「几次可能有问题」')
  }

  // 专家详情：能力说明必须排在资料清单前面，资料清单默认折叠
  {
    drive = { seq: tabs[1][1], i: 0 }
    collected = []
    walk({ type: page, props: {} }, [])
    drive = null
    const detail = collected.join(' ')
    const ability = detail.indexOf(EN ? 'What this expert helps with' : '这位专家能帮你什么')
    const task = detail.indexOf(EN ? 'Find by task' : '按任务找资料')
    const files = detail.indexOf(EN ? 'What is in here' : '这里有什么资料 ·')
    if (detail.length && ability < 0) failures.push('详情：缺少「这位专家能帮你什么」')
    if (detail.length && ability >= 0 && task >= 0 && ability > task) failures.push('详情：「这位专家能帮你什么」应排在「按任务找资料」之前')
    if (detail.length && files >= 0 && task >= 0 && files < task) failures.push('详情：资料清单不应排在「按任务找资料」之前')
    const chips = detail.indexOf(EN ? 'Content score' : '资料分')
    if (detail.length && chips < 0) failures.push('详情：星级下面缺少「资料分 / 使用分 / 自测」胶囊')
    if (detail.length && detail.indexOf(EN ? 'All six dimensions' : '六项明细') < 0) failures.push('详情：六维明细应折叠在「六项明细」里')
    if (detail.length && files < 0) failures.push('详情：缺少折叠的资料清单')
    if (!EN && detail.indexOf('最弱一项是') < 0) failures.push('详情：六项明细的折叠标题要指出最弱一项')
    // 缺口：必须把「哪几句没查到」列出来，而不只是次数
    if (detail.indexOf(EN ? 'Topics it could not answer' : '它答不上来的事') < 0) failures.push('详情：缺少缺口主题清单')
    if (detail.indexOf(EN ? 'handled' : '已处理 ') < 0) failures.push('详情：已处理的缺口应收进折叠行')
    if (!EN && detail.indexOf('它答不上来的事（3 件 / 共 4 次）') < 0) failures.push('详情：顶部条数应只算正文里的（3 件 / 共 4 次）')
    if (!EN && detail.indexOf('捏捏视频开场白怎么写') >= 0) failures.push('详情：自动回收的缺口不该出现在正文里')
    if (detail.indexOf(EN ? 'Approve research' : '同意去查') < 0) failures.push('详情：缺少「同意去查」授权按钮')
    if (!EN && detail.indexOf('正文行高与字号怎么配') < 0) failures.push('详情：缺口清单没有列出主题')
    if (!EN && detail.indexOf('已排队 · 等开查') < 0) failures.push('详情：点过「同意去查」的应显示已排队状态')
    if (!EN && detail.indexOf('已补资料') < 0) failures.push('详情：补过资料的缺口应标「已补资料」')
    if (!EN && detail.indexOf('排队中 · 前面还有 1 条') < 0) failures.push('详情：排队中的缺口应显示前面还有几条')
  }

  if (EN) {
    if (!text.includes('Experts used')) failures.push('EN：没有显示每个会话用到的专家')
    if (!text.includes('Consulted the')) failures.push('EN：句子没有翻成英文')
    if (!text.includes('Activity')) failures.push('EN：缺少 Activity 页签')
  } else {
    if (!text.includes('用到的专家')) failures.push('调用记录：没有显示每个会话用到的专家')
    if (!text.includes('全部记录')) failures.push('调用记录：缺少选择会话的下拉框')
    if (!text.includes('设置')) failures.push('标签行：缺少「设置」入口')
    if (!text.includes('专家')) failures.push('标签行：缺少「专家」页签')
    if (!text.includes('叫来了') && !text.includes('咨询了')) failures.push('调用记录：句子没有说人话（应是「咨询了 / 叫来了」）')
    if (!text.includes('刷新')) failures.push('标签行：缺少「刷新」按钮')
  }
  {
    const src = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
    if (src.includes('rgba(250, 250, 252')) failures.push('刷新：还留着整块白闪遮罩（某个应用建议去掉）')
    if (!src.includes('刷新中')) failures.push('刷新：没有「刷新中」状态')
    if (!src.includes('opacity 100ms ease-out')) failures.push('刷新：没有数据回来后的 100ms 淡入')
  }
  if (!EN) {
    if (!text.includes('子任务 · 测模型是否主动加载专家技能')) failures.push('调用记录：子任务没有标出身份')
    if (text.includes('示例会话 A 的子会话')) failures.push('调用记录：子会话被单列成了一条，应该并进父会话')
  }
}

// DUMP_HTML=路径 时把「概况」渲染成静态 HTML，方便截图复核布局
if (process.env.DUMP_HTML) {
  const CSS_KEBAB = (k) => k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())
  const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const toHtml = (node) => {
    if (node === null || node === undefined || node === false || node === true) return ''
    if (typeof node === 'string' || typeof node === 'number') return esc(node)
    if (Array.isArray(node)) return node.map(toHtml).join('')
    if (typeof node !== 'object') return ''
    if (typeof node.type === 'function') return toHtml(node.type(node.props || {}))
    const spec = node.props || {}
    const tag = typeof node.type === 'string' ? node.type : 'div'
    const style = spec.style
      ? Object.keys(spec.style).map((k) => CSS_KEBAB(k) + ':' + (typeof spec.style[k] === 'number' && !/^(zIndex|fontWeight|opacity|flex|flexGrow|flexShrink|gridColumn|lineHeight|order)$/.test(k) ? spec.style[k] + 'px' : spec.style[k])).join(';')
      : ''
    const attrs = (style ? ' style="' + esc(style) + '"' : '') +
      (spec.title ? ' title="' + esc(spec.title) + '"' : '') +
      (tag === 'button' ? ' type="button"' : '')
    const kids = toHtml(node.children && node.children.length ? node.children : spec.children)
    return '<' + tag + attrs + '>' + kids + '</' + tag + '>'
  }
  const dumpTab = tabs[Number(process.env.DUMP_TAB || 0)] || tabs[0]
  drive = { seq: dumpTab[1], i: 0 }
  const tree = page({})
  drive = null
  const html = '<!doctype html><meta charset="utf-8"><body style="margin:0;padding:20px;background:#f6f7f9;font-family:system-ui,\'Microsoft YaHei\',sans-serif;color:#1f2937">' + toHtml(tree) + '</body>'
  fs.writeFileSync(process.env.DUMP_HTML, html, 'utf8')
  console.log('已导出 ' + process.env.DUMP_HTML)
}

if (failures.length > 0) {
  console.error('渲染失败：')
  for (const item of new Set(failures)) console.error('  ' + item)
  process.exit(1)
}
console.log('OK：左栏入口「' + row.spec.label() + '」，' + tabs.length + ' 个视图渲染通过')

// 老宿主没有 conversation.chat.reasoning.body 这个插槽时：开关必须置灰并写明原因，
// 而不是让用户打开一个永远不生效的开关。
{
  api.apply({
    effect(fn) { const d = fn(); return typeof d === 'function' ? d : () => {} },
    slots: {
      inject(name, factory) {
        if (name === 'conversation.chat.reasoning.body') throw new Error('unknown slot')
        return factory()
      },
      register(spec, component) {
        if (spec.name === 'main') page = component
        return () => {}
      },
    },
  })
  drive = { seq: seqFor('settings', experts, null, '', 'cot'), i: 0 }
  collected = []
  walk({ type: page, props: {} }, collected)
  const text = collected.map((node) => textsOf(node, [])).flat().join('\n')
  if (!text.includes('没有思考块插槽')) throw new Error('缺插槽时设置页没有写明原因')
  if (!text.includes('升级')) throw new Error('缺插槽时的提示没说该怎么办')
  drive = null
}
