import { readSettings } from './settings.js'
import { rhythmGuide } from './guidance.js'
import { missGuidance } from './guidance.js'
import { rowsOf, keywordHit } from './trigger.js'
import { sourcesOf, renderSources, LEVEL_LABELS } from './sources.js'
import { join, resolve as resolvePath } from 'node:path'
import fs from 'node:fs'
import { renderSurvey, renderManifest, slugify, parseFrontmatter, ExpertLibrary, MISSING_GUIDE } from './library.js'
import { ingestSource } from './ingest.js'
import { readRule, checkGate, RULE_REL } from './rule-gate.js'
import {
  createResearchPlan,
  loadPlan,
  addNote,
  nextSteps,
  closePlan,
  checkBeforeIngest,
  listPlans,
  findSimilar,
} from './research-plan.js'
import { recordRetrieval, recordRetrievalFailure } from './audit.js'
import { remindedRecently } from './trigger.js'
import { checkAnswer } from './check-answer.js'
import { readSourceText, decideExpert, docFacts } from './classify.js'
import { noteCreateOffer, takeCreateDecision } from './create-gate.js'
import { createRequire } from 'node:module'
import { runCandidateAction } from './experience-candidates.js'

const pkgVersion = createRequire(import.meta.url)('../package.json').version


// 同一份资料可能从三条路进来：语义检索（|v|）、manifest 主题（|t|）、index.md 表格（|row|/|r|）。
// 旧去重键各算各的，导致一个目录占掉多个候选位（2026-11-23 会话 e46b7000 轮 13：1 份占 3 条）。
// 统一按「真实路径」去重：斜杠归一、目录落到里面的 README.md、Windows 不区分大小写。
function realKeyOf(file) {
  const raw = String(file || '').replace(/\\/g, '/').trim()
  if (!raw) return ''
  try {
    const abs = resolvePath(raw)
    const st = fs.statSync(abs)
    if (st.isDirectory()) return resolvePath(abs, 'README.md').toLowerCase()
    return abs.toLowerCase()
  } catch {
    return raw.toLowerCase()
  }
}

// 「命中」口径（2026-11-24 定）：语义相似度 ≥ c60（0.515，开发对照线）算命中；
// 交付仍按去重后前 8 条列出，命中数与交付数分开显示（目录也算一条）。
const HIT_MIN = 0.515

// 兼容旧对象：早期命中项只把分数写在 why 里，没有数值字段。
function scoreOf(hit) {
  if (typeof hit?.score === 'number') return hit.score
  const m = /相似度 ([0-9.]+)/.exec(String(hit?.why ?? ''))
  return m ? Number(m[1]) : null
}

// 调研三件套除 text 外还会回传编号与计数，schema 不声明宿主就按 additionalProperties:false 整条拒收。
const researchValueSchema = {
  type: 'object',
  properties: {
    text: { type: 'string' },
    planId: { type: 'string' },
    dupes: { type: 'number' },
    effect: { type: 'string' },
    covered: { type: 'number' },
    uncovered: { type: 'number' },
  },
  required: ['text'],
  additionalProperties: false,
}

const textValueSchema = {
  type: 'object',
  properties: {
    text: { type: 'string' },
    expert: { type: 'string' },
    count: { type: 'number' },
    // 2.3.53 起低档会返回 gated:'low'；schema 必须声明，否则宿主按 additionalProperties:false 拒收整个结果
    gated: { type: 'string' },
    // 规则闸门：expert_rule_read 返回的读取凭据与版本，供 expert_ingest 直接复用
    readId: { type: 'string' },
    version: { type: 'string' },
    rel: { type: 'string' },
    // 候选区未配置或不安全时，工具明确标记不可用；宿主 schema 必须允许这个字段。
    unavailable: { type: 'boolean' },
  },
  required: ['text'],
  additionalProperties: false,
}

const findValueSchema = {
  type: 'object',
  properties: {
    text: { type: 'string' },
    count: { type: 'number' },
    missing: { type: 'boolean' },
    // 2.3.53 起低档返回 gated:'low'；schema 必须声明，否则宿主按 additionalProperties:false 拒收整个结果
    gated: { type: 'string' },
  },
  required: ['text', 'missing'],
  additionalProperties: false,
}

/** 关键词切成词：中文整段、英文小写、按空白和标点断开。 */
function tokenize(query) {
  return String(query ?? '')
    .toLowerCase()
    .split(/[\s,，、/|·:：;；]+/)
    .filter((token) => token.length > 0)
}

function matchesAny(hay, tokens) {
  const text = String(hay ?? '').toLowerCase()
  return tokens.some((token) => text.includes(token))
}

const objectSchema = (properties, required = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const MODES = ['parallel', 'serial', 'workspace']

async function recordMiss(library, expertId, query) {
  try {
    await library.appendTrace({ ts: new Date().toISOString(), kind: 'miss', expert: expertId || '', query: String(query ?? '').slice(0, 120) })
  } catch {
    /* 记账失败不影响查询 */
  }
}

async function handoffHint(library, expertId, query) {
  if (!expertId) return null
  try {
    const rows = await rowsOf(library)
    const hit = keywordHit(String(query ?? ''), rows.filter((row) => row.expertId !== expertId))
    if (!hit) return null
    const target = await library.readExpert(hit.expertId)
    await library.appendTrace({
      ts: new Date().toISOString(),
      kind: 'handoff',
      expert: expertId,
      target: hit.expertId,
      query: String(query ?? '').slice(0, 120),
    })
    return {
      target: hit.expertId,
      text: `这个问题看起来不归「${expertId}」管，更像「${target.title}」（${hit.expertId}）的事。正确做法：先调 lookup_expert_knowledge({ expert: "${hit.expertId}", query }) 用那边资料回答；如果那边也没有，再回来问用户。不要自己凭记忆编，也不要在本专家这里新建资料。`,
    }
  } catch {
    return null
  }
}

function queryExpert(args) {
  return typeof args?.expert === 'string' && args.expert ? args.expert : ''
}

function renderText(args, value) {
  return [{ type: 'text', text: String(value?.text ?? '') }]
}

function assertExpertId(id) {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) {
    throw new Error(`专家 id 必须是小写字母/数字/连字符：${id}`)
  }
  return id
}

function cell(value) {
  return String(value ?? '').replace(/\|/g, '/').replace(/\r?\n/g, ' ').trim()
}

async function regenerateIndex(library) {
  const experts = await library.listExperts()
  const lines = ['# 专家库索引', '', `根目录：${library.root}`, '']
  lines.push('| 专家 | 标题 | 阶段 | 星级 | 分数 | 卡在哪 | 模式 | 更新 |', '|---|---|---|---|---|---|---|---|')
  for (const expert of experts) {
    lines.push(
      `| ${expert.id} | ${cell(expert.title)} | ${expert.stage} | ${expert.stars} | ${expert.maturity?.score ?? ''} | ${cell(expert.maturity?.blockers?.join('；') ?? '')} | ${expert.mode} | ${cell(expert.updatedAt)} |`,
    )
  }
  lines.push('')
  await library.writeText('index.md', lines.join('\n'))
  return experts
}

/** 从工具执行上下文里取会话 id；取不到就不写这个字段。 */
/** 是不是插件自己派发的调研子会话：它只输出结论，不该自己记进度、也不该再开工作区。 */
export function isDispatchChild(exec) {
  return String(sessionIdOf(exec) ?? '').startsWith('session-expert-task-')
}

/**
 * 判定子会话的正文是不是「其实没干成」。
 * 子会话没有读写工具时不会报错，只会写一段「我没有工具 / 做不了」，
 * 以前这种也记 done，进度就成了假的。
 */
export function looksUnfinished(text) {
  const value = String(text ?? '').trim()
  if (value.length < 40) return true
  return /没有(文件)?(读写|读文件|写入)?工具|没有读写|无法读取|读不了|写不了|做不了|没法(做|读|写)|工具.{0,6}(缺失|不可用)|blocked/i.test(value)
}

export function sessionIdOf(exec) {
  const id = exec?.agent?.session?.id ?? exec?.session?.id ?? exec?.sessionId ?? exec?.agent?.sessionId
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

/**
 * 专家名规范（用户 2026-11-18 定）：最多 6 个字，两个字的自动补「专家」；名字要能对上受控词表的锚点。
 * 例：AI 生图 → 图像生成专家；界面与交互 → 界面交互专家；阅读器 → 阅读器专家。
 */
export function normalizeExpertTitle(input) {
  const raw = String(input ?? '').trim()
  if (!raw) throw new Error('专家名不能为空：给一个 2–6 个字的名字，例如「图像生成专家」')
  const chars = Array.from(raw.replace(/\s+/g, ''))
  if (chars.length > 6) {
    throw new Error(`专家名最多 6 个字：现在「${raw}」是 ${chars.length} 个字，缩短到 6 个字以内`)
  }
  if (chars.length <= 3 && !raw.endsWith('专家')) return `${raw}专家`
  return raw
}

export function createToolDefinitions(library, hooks = {}) {
  const trace = (entry, exec) => {
    const session = sessionIdOf(exec)
    return library.appendTrace(session ? { ...entry, session } : entry).catch(() => {})
  }
  const changed = () => {
    try {
      hooks.invalidate?.()
    } catch {
      /* 目录刷新失败不影响写入结果 */
    }
  }

  return [
    {
      name: 'expert_list',
      description: '列出本机专家库里的所有领域专家，含阶段（起步/可用/可靠/权威）、星级、分数、卡在哪一维、模式与调研进度。',
      parameters: objectSchema({}),
      output: { schema: textValueSchema, render: renderText },
      async execute() {
        const experts = await library.listExperts()
        if (experts.length === 0) {
          return { text: `专家库为空（${library.root}）。用 expert_create 新建一个专家。`, count: 0 }
        }
        const rows = experts.map((expert) => {
          const done = expert.survey.steps.filter((step) => step.done).length
          const total = expert.survey.steps.length
          return `${expert.id}\t${expert.stage}\t${expert.stars}\t${expert.maturity?.score ?? ''}\t${expert.mode}\t${done}/${total}\t${expert.title}\t${expert.maturity?.blockers?.join('；') ?? ''}`
        })
        const selfTests = experts.filter((expert) => expert.maturity?.queries)
        const tail = selfTests.length ? ['', ...selfTests.map((expert) => `${expert.id}：${expert.maturity.queries.text}`)] : []
        return { text: [`专家库：${library.root}`, 'id\t阶段\t星级\t分数\t模式\t步骤\t标题\t卡在哪', ...rows, ...tail].join('\n'), count: experts.length }
      },
    },

    {
      name: 'expert_create',
      description: '在专家库里新建一个领域专家目录，生成 SKILL.md 与 manifest.json，并更新 index.md。已存在则不覆盖，只返回现状。',
      parameters: objectSchema(
        {
          id: { type: 'string', description: '专家 id，小写字母/数字/连字符，例如 ai-image' },
          title: { type: 'string', description: '中文标题，例如 AI 生图' },
          description: { type: 'string', description: '一句话说明这个专家管什么，会进技能目录' },
          whenToUse: { type: 'string', description: '什么时候该加载它（可选）' },
          skill: { type: 'boolean', description: '是否注册成独立技能（默认 false，只做资料目录；true 用于总入口这类需要被模型直接发现的专家）' },
        },
        ['id', 'title', 'description'],
      ),
      output: { schema: textValueSchema, render: renderText },
      async execute(args, exec) {
        // 用户定：插件不许自己建专家，必须有用户本人的原话同意（模型替他答应不算）。
        const session = sessionIdOf(exec)
        if (session) {
          // 到真要建时才判：把用户原话交给语义判断（模型优先），「可以」「2」「选 B」都算同意。
          const verdict = await takeCreateDecision(session, hooks.consentJudge)
          if (verdict !== 'agree') {
            noteCreateOffer(session, 5)
            throw new Error(
              `新建专家要你本人点头（插件 v${pkgVersion}，语义判定=${verdict}）：插件不会自己建。请先把建议说给用户——这位专家管什么、id 叫什么、为什么现有专家不够用；用户回「可以/新建」之后再来建。`,
            )
          }
        }
        const id = assertExpertId(slugify(args.id))
        // 工具入参对象可能被宿主冻结，不能改写 args（2026-11-18 修：直接赋值会抛 Cannot assign to read only property）
        const title = normalizeExpertTitle(args.title)
        await library.ensureRoot()
        const dir = library.expertDir(id)
        const skillPath = join(dir, 'SKILL.md')
        const exists = await library.readText(join(library.expertRel(id), 'SKILL.md')).then(() => true).catch(() => false)
        if (exists) {
          const expert = await library.readExpert(id)
          return { text: `专家 ${id} 已存在（${expert.title}，${expert.stage} ${expert.stars}），未覆盖。`, expert: id }
        }
        const frontmatter = [
          '---',
          `name: expert-${id}`,
          `description: ${args.description.replace(/\r?\n/g, ' ')}`,
          ...(args.whenToUse ? [`when-to-use: ${args.whenToUse.replace(/\r?\n/g, ' ')}`] : []),
          '---',
          '',
          `# ${title}`,
          '',
          '## 先读这里',
          '',
          '- `references/`：分主题的资料文件，按需读取，不要整目录灌进上下文。',
          '- `survey.md`：尽调计划与进度，续跑前先读它。',
          '',
          '## 使用方式',
          '',
          '1. 先读 `references/index.md`（若有）确定要查哪几份。',
          '1b. 库里若有 `references/queries.md`，那是「常见问题怎么找」的自测表，可据此判断覆盖够不够。',
          '2. 只读与当前问题相关的文件，读完在回复里标注来源文件名。',
          '3. 拿不到结论时说明缺什么资料，不要编造。',
          '',
          MISSING_GUIDE,
          '',
        ].join('\n')
        await library.writeText(join(library.expertRel(id), 'SKILL.md'), frontmatter)
        await library.writeText(join(library.expertRel(id), 'references', 'index.md'), `# ${title} · 资料索引\n\n| 文件 | 管什么 |\n|---|---|\n`)
        await library.writeText(
          join(library.expertRel(id), 'references', 'queries.md'),
          [
            `# ${title} · 常见问题自测`,
            '',
            '把用户真会问的话写进来（8–12 条），插件会跑一遍看能不能找到对应资料。',
            '',
            '| 用户会怎么问 | 该命中哪份 | 要点 | 上次自测 |',
            '| --- | --- | --- | --- |',
            '| （替换成第一条真实问法） | （资料目录名） | （必须能答出来的要点） |  |',
            '',
          ].join('\n'),
        )
        await library.writeJson(join(library.expertRel(id), 'manifest.json'), renderManifest({
          id,
          title,
          description: args.description,
          mode: 'serial',
          status: 'draft',
          expose: args.skill === true ? 'skill' : 'none',
        }))
        await regenerateIndex(library)
        await trace({ kind: 'write', expert: id, path: `${id}/SKILL.md` }, exec)
        changed()
        return { text: `已创建专家 ${id}（${title}${args.skill === true ? '，已注册为技能' : '，只做资料目录'}）：\n- ${skillPath}\n- ${join(dir, 'survey.md')}（尚未生成）\n- ${join(dir, 'references', 'index.md')}`, expert: id }
      },
    },

    {
      name: 'expert_plan',
      description: '为某个专家写尽调计划到 survey.md（目标 + 步骤 + 模式）。只传要改的项：不传 steps 就保留现有步骤与打勾状态，不传 mode 就沿用当前模式，不传 goal 就保留原目标。',
      parameters: objectSchema(
        {
          expert: { type: 'string', description: '专家 id' },
          goal: { type: 'string', description: '这次尽调要回答的问题（可选）' },
          mode: { type: 'string', enum: MODES, description: '并行/串行/独立工作区（可选）' },
          steps: { type: 'array', items: { type: 'string' }, description: '调研步骤，按执行顺序（可选，传了就整体替换）' },
          title: { type: 'string', description: '计划标题（可选）' },
        },
        ['expert'],
      ),
      output: { schema: textValueSchema, render: renderText },
      async execute(args, exec) {
        const id = assertExpertId(args.expert)
        const expert = await library.readExpert(id)
        const steps = Array.isArray(args.steps)
          ? args.steps.map((step) => {
              const existing = expert.survey.steps.find((item) => item.text === step)
              return { text: step, done: existing?.done ?? false }
            })
          : expert.survey.steps
        const mode = args.mode ?? expert.survey.mode
        const goal = args.goal ?? expert.survey.goal
        const content = renderSurvey({
          title: args.title ?? `${expert.title} · 尽调计划`,
          goal,
          mode,
          steps,
          records: expert.survey.records,
        })
        await library.writeText(join(library.expertRel(id), 'survey.md'), content)
        await library.writeJson(join(library.expertRel(id), 'manifest.json'), renderManifest({ ...expert, mode, status: 'surveying' }))
        await regenerateIndex(library)
        await trace({ kind: 'plan', expert: id, path: `${id}/survey.md`, mode }, exec)
        changed()
        return { text: `已写入 ${id}/survey.md（${mode}，${steps.length} 步，目标${args.goal ? '已更新' : '未变'}）。`, expert: id }
      },
    },

    {
      name: 'expert_mode',
      description: '切换某个专家的调研模式（parallel 并行 / serial 串行 / workspace 独立工作区），不动步骤与进度记录。',
      parameters: objectSchema(
        {
          expert: { type: 'string', description: '专家 id' },
          mode: { type: 'string', enum: MODES, description: '要切换到的模式' },
        },
        ['expert', 'mode'],
      ),
      output: { schema: textValueSchema, render: renderText },
      async execute(args, exec) {
        const id = assertExpertId(args.expert)
        const expert = await library.readExpert(id)
        if (expert.survey.steps.length === 0) {
          return { text: `专家 ${id} 还没有调研计划，先用 expert_plan 定步骤再切模式。`, expert: id }
        }
        await library.updateSurvey(id, { mode: args.mode })
        await library.writeJson(join(library.expertRel(id), 'manifest.json'), renderManifest({ ...expert, mode: args.mode }))
        await regenerateIndex(library)
        await trace({ kind: 'plan', expert: id, path: `${id}/survey.md`, mode: args.mode, action: 'mode' }, exec)
        changed()
        const hint = args.mode === 'parallel'
          ? '下一步用 expert_dispatch 一次拿到全部子任务提示。'
          : args.mode === 'serial'
            ? '下一步用 expert_next 拿一条，做完 expert_record 再拿下一条。'
            : '下一步用 expert_workspace 建独立工作区，在新会话里跑。'
        return { text: `专家 ${id} 已切到 ${args.mode}。${hint}`, expert: id }
      },
    },

    {
      name: 'expert_next',
      description: '串行模式专用：返回下一条还没完成的调研步骤（含现成的子任务提示），你做完这一步调 expert_record 记进度，再调一次拿下一步。全部完成时返回收尾建议。',
      parameters: objectSchema({ expert: { type: 'string', description: '专家 id' } }, ['expert']),
      output: { schema: textValueSchema, render: renderText },
      async execute(args, exec) {
        const id = assertExpertId(args.expert)
        const expert = await library.readExpert(id)
        const base = library.expertDir(id)
        const pending = expert.survey.steps.filter((step) => !step.done)
        if (expert.survey.steps.length === 0) {
          return { text: `专家 ${id} 还没有调研计划，先用 expert_plan 定步骤。`, expert: id, count: 0 }
        }
        if (pending.length === 0) {
          const next = expert.survey.mode === 'parallel'
            ? '计划已全部完成。若要补料，用 expert_plan 追加步骤后 expert_dispatch。'
            : '计划已全部完成。若要补料，用 expert_plan 追加步骤，会从新步骤继续。'
          return { text: next, expert: id, count: 0 }
        }
        const step = pending[0]
        const mode = expert.survey.mode || 'serial'
        let rhythmLine = ''
        try {
          const settings = await readSettings(library.root)
          rhythmLine = rhythmGuide({ reportMode: settings?.reportMode })
        } catch {}
        const modeLine = mode === 'serial'
          ? `当前模式：serial（在本会话按步骤检索，不派子智能体、不手写资料目录）。`
          : `当前模式：${mode}。`
        const prompt = [
          `你是「${expert.title}」专家库的调研执行者（专家 id：${id}），本轮只做一步。`,
          modeLine,
          `步骤 ${step.index}：${step.text}`,
          `资料与产出都在 ${base} 下，先读 ${join(base, 'references', 'index.md')} 找对应资料。`,
          `产出：一份结论型 md，写到 ${join(base, 'references')} 下（文件名带主题），格式＝结论速查 + 每条标来源 + 末尾「冲突与未验证」。`,
          `不要动已有结论文件，不要动其它专家目录。`,
          `完成后：调 expert_record（expert=${id}, step=${step.index}, status=done, summary=关键数字与来源），然后再调 expert_next 拿下一步。`,
          `回复只写 3–8 行摘要，不要贴全文。`,
        ].join('\n')
        const remaining = pending.length - 1
        return {
          text: [
            `还剩 ${pending.length} 步，这条是第 ${step.index} 步（${mode}）。`,
            '',
            prompt,
            '',
            `这一步做完后，用 expert_record({ expert: "${id}", step: ${step.index}, status: "done", summary: "关键数字与来源" }) 写回 ${join(base, 'survey.md')}，再调 expert_next 拿下一步（还剩 ${remaining} 步）。`,
            rhythmLine ? '' : '',
            rhythmLine,
          ].filter((line) => line !== undefined).join('\n'),
          expert: id,
          count: pending.length,
        }
      },
    },

    {
      name: 'expert_record',
      description: '给专家的 survey.md 追加一条进度记录；可把某一步标记完成。调研过程中每完成一步就调用一次。',
      parameters: objectSchema(
        {
          expert: { type: 'string', description: '专家 id' },
          step: { type: 'number', description: '第几步（从 1 开始）' },
          status: { type: 'string', enum: ['done', 'blocked', 'skipped'], description: '这一步的结果' },
          summary: { type: 'string', description: '结论摘要，写关键数字与来源，不写空话' },
          markStepDone: { type: 'boolean', description: '是否同时把该步在步骤列表里打勾' },
          force: { type: 'boolean', description: '跳过前面未完成的步骤硬记（需在 summary 里写清为什么）' },
        },
        ['expert', 'step', 'status', 'summary'],
      ),
      output: { schema: textValueSchema, render: renderText },
      async execute(args, exec) {
        const id = assertExpertId(args.expert)
        if (isDispatchChild(exec)) {
          return { text: '这是派发出来的调研子会话：把结论写在正文里，进度由 expert_dispatch 统一记，别自己调 expert_record。', expert: id, count: 0 }
        }
        const expert = await library.readExpert(id)
        if (args.force !== true && args.status !== 'skipped') {
          const blocking = expert.survey.steps.filter((step) => step.index < args.step && !step.done)
          if (blocking.length > 0) {
            return {
              text: [
                `第 ${args.step} 步前面还有 ${blocking.length} 步没完成，按顺序不能跳过：`,
                ...blocking.map((step) => `- 第 ${step.index} 步：${step.text}`),
                `先做第 ${blocking[0].index} 步（可用 expert_next 取现成子任务），或确实要跳就传 force: true 并在 summary 里写原因。`,
              ].join('\n'),
              expert: id,
              count: 0,
            }
          }
        }
        const steps = expert.survey.steps.map((item, index) =>
          index + 1 === args.step ? { ...item, done: args.markStepDone === true || args.status === 'done' ? true : item.done } : item,
        )
        const records = [...expert.survey.records, { step: args.step, status: args.status, note: args.summary, at: new Date().toISOString().slice(0, 16).replace('T', ' ') }]
        const content = renderSurvey({ title: `${expert.title} · 尽调计划`, goal: expert.survey.goal, mode: expert.survey.mode, steps, records })
        await library.writeText(join(library.expertRel(id), 'survey.md'), content)
        const done = steps.filter((step) => step.done).length
        const status = done >= steps.length && steps.length > 0 ? 'ready' : 'surveying'
        await library.writeJson(join(library.expertRel(id), 'manifest.json'), renderManifest({ ...expert, status }))
        await regenerateIndex(library)
        await trace({ kind: 'write', expert: id, path: `${id}/survey.md`, step: args.step, status: args.status }, exec)
        changed()
        return { text: `已记录 ${id} 第 ${args.step} 步：${args.status}（${done}/${steps.length}）。`, expert: id }
      },
    },

    {
      name: 'expert_workspace',
      description:
        '为专家建独立调研工作区：写 <根>\\<专家>\\workspace\\brief.md，并直接开一个新会话（带开场消息）跑这一轮，不占主对话上下文；宿主没有 agents 服务时退回给开场提示。',
      parameters: objectSchema(
        {
          expert: { type: 'string', description: '专家 id' },
          goal: { type: 'string', description: '这一轮工作区要查清什么；省略则用 survey.md 的目标' },
        },
        ['expert'],
      ),
      output: { schema: textValueSchema, render: renderText },
      async execute(args, exec) {
        const id = assertExpertId(args.expert)
        if (isDispatchChild(exec)) {
          return { text: '这是派发出来的调研子会话，不要再开工作区：直接把结论写在正文里结束本轮。', expert: id, count: 0 }
        }
        const { research } = await readSettings(library.root)
        if (research !== 'workspace') {
          const why = research === 'serial'
            ? '当前是「一条条查」，不开新会话：按 expert_next 一步步做，结论用 expert_record 记回去。'
            : '当前是「并行派发」，用 expert_dispatch 派子智能体，不要开工作区。'
          return { text: `没有开工作区：${why}（可在设置里改「调研的时候怎么查」）`, expert: id, count: 0 }
        }
        const expert = await library.readExpert(id)
        const goal = String(args.goal ?? expert.survey.goal ?? '').trim() || '（未写目标）'
        const steps = expert.survey.steps.length > 0
          ? expert.survey.steps.map((step) => `- [${step.done ? 'x' : ' '}] ${step.index}. ${step.text}`)
          : ['- （未定步骤，可用 expert_plan 补）']
        const base = library.expertDir(id)
        const brief = [
          `# ${expert.title} · 工作区简报`,
          '',
          `专家 id：${id}　技能名：${expert.skillName}`,
          `专家目录：${base}`,
          `资料索引：${join(base, 'references', 'index.md')}`,
          '',
          '## 目标',
          '',
          goal,
          '',
          '## 步骤',
          '',
          ...steps,
          '',
          '## 规矩',
          '',
          '1. 产出只写进本工作区的 `out\\`，或经确认后写 `references\\`；不改已有结论文件。',
          '2. 每完成一步，调 `expert_record` 把结论记回 `survey.md`（写完再继续下一步）。',
          '3. 回复里写清用了哪几份资料、关键数字与日期；资料没有的写「资料未覆盖」，不要臆测。',
          '4. 回到主会话时只报摘要（做了什么、结论、还缺什么），不要贴长文。',
          '',
        ].join('\n')
        const briefPath = join(base, 'workspace', 'brief.md')
        await library.writeText(join(library.expertRel(id), 'workspace', 'brief.md'), brief)
        await library.writeText(join(library.expertRel(id), 'workspace', 'out', '.gitkeep'), '')
        const kickoff = [
          `你在「${expert.title}」的独立调研工作区里工作。先读 ${join(base, 'workspace', 'brief.md')}，`,
          `按其中目标和步骤调研；资料先看 ${join(base, 'references', 'index.md')}。`,
          `产出写本工作区 out\\；每步完成调 expert_record 记回 ${join(base, 'survey.md')}。`,
        ].join('')
        const workspaceDir = join(base, 'workspace')
        const opened = hooks.openWorkspace
          ? await hooks.openWorkspace({ expertId: id, cwd: workspaceDir, kickoff, exec })
          : hooks.openSession
            ? await hooks.openSession({ expertId: id, cwd: workspaceDir, kickoff, exec })
            : { sessionId: null, error: '没有接入会话能力' }
        if (opened.sessionId) {
          try {
            hooks.watchWorkspace?.({ expertId: id, sessionId: opened.sessionId })
          } catch {
            /* 收尾监听挂了不影响开会话 */
          }
          await library.appendTrace({
            ts: new Date().toISOString(),
            kind: 'workspace',
            expert: id,
            path: `${id}/workspace/brief.md`,
            session: opened.sessionId,
          })
          return {
            text: [
              `工作区已建：${workspaceDir}`,
              `简报：${briefPath}`,
              opened.reused
                ? `接着用原来那个会话：${opened.sessionId}（没有新开会话，开场消息已投进去）`
                : `新会话已开好：${opened.sessionId}（工作目录＝该 workspace，开场消息已投进去）`,
              opened.error ? `注意：${opened.error}` : '',
              '主会话不用等它，之后用 expert_status 看进度就行。',
            ].filter(Boolean).join('\n'),
            expert: id,
            count: 1,
          }
        }
        return {
          text: [
            `工作区已建：${workspaceDir}`,
            `简报：${briefPath}`,
            opened.error ? `没能自动开新会话：${opened.error}` : '',
            '',
            '改在新会话里开场用这段：',
            '',
            kickoff,
            '',
            '注意：新会话的工作目录请设为该 workspace；主会话只看 expert_status 的进度摘要。',
          ].filter(Boolean).join('\n'),
          expert: id,
          count: 0,
        }
      },
    },

    {
      name: 'expert_dispatch',
      description:
        '真并行派发：为每个未完成步骤各建一个独立会话跑调研，跑完把结论自动记回 survey.md，并返回一段合并去重 prompt。不传 steps 就用 survey.md 里未完成的步骤；run=false 只出 prompt、不建会话。',
      parameters: objectSchema(
        {
          expert: { type: 'string', description: '专家 id' },
          steps: { type: 'array', items: { type: 'string' }, description: '要并发调研的步骤文本；省略则取未完成步骤' },
          run: { type: 'boolean', description: '是否真的建会话跑（默认 true）。只想看 prompt 时传 false' },
        },
        ['expert'],
      ),
      output: { schema: textValueSchema, render: renderText },
      async execute(args, exec) {
        const id = assertExpertId(args.expert)
        if (isDispatchChild(exec)) {
          return { text: '这是调研子会话，不能再向外派发；把结论写回并结束本轮即可。', expert: id, count: 0 }
        }
        const { research } = await readSettings(library.root)
        if (research !== 'parallel') {
          const why = research === 'serial'
            ? '当前是「一条条查」：用 expert_next 拿到下一步的子任务提示，自己做完再 expert_record。'
            : '当前是「独立工作区」：在 expert_workspace 开出的那个会话里一条条做，不要再向外派发。'
          return { text: `没有派发：${why}（可在设置里改「调研的时候怎么查」）`, expert: id, count: 0 }
        }
        const expert = await library.readExpert(id)
        const base = library.expertDir(id)
        // 传 steps 时要对齐 survey.md 里已有的步骤序号：按文本匹配复用原序号，
        // 匹配不到才当新步骤排在末尾。否则「只重跑第 2 步」会被当成第 1 步记回去。
        const picked = Array.isArray(args.steps) && args.steps.length > 0
          ? args.steps.map((text, offset) => {
            const wanted = String(text).trim()
            const hit = expert.survey.steps.find((step) => !step.done && String(step.text).trim() === wanted)
            return hit ?? { index: expert.survey.steps.length + offset + 1, text: wanted, done: false }
          })
          : expert.survey.steps.filter((step) => !step.done)
        if (picked.length === 0) {
          return { text: `专家 ${id} 没有待调研步骤：先用 expert_plan 定计划，或显式传 steps。`, expert: id, count: 0 }
        }
        if (isDispatchChild(exec)) {
          return { text: '这是调研子会话，不能再向外派发；把结论写回并结束本轮即可。', expert: id, count: 0 }
        }
        const prompts = picked.map((step) =>
          [
            `你是「${expert.title}」专家库的调研子智能体（专家 id：${id}）。`,
            `只做第 ${step.index} 步：${step.text}`,
            `资料与产出都在 ${base} 下，先读 ${join(base, 'references', 'index.md')} 找对应资料。`,
            `产出：一份结论型 md，写到 ${join(base, 'references')} 下（文件名带主题），格式＝结论速查（每条一句可执行做法）+ 每条标来源路径与行号 + 末尾「冲突与未验证」。`,
            `不要改写已有文件，不要动其它专家目录。`,
            `返回：3–8 行摘要，写关键数字与用了哪些资料，不要贴全文。`,
          ].join('\n'),
        )
        const mergePrompt = [
          `你是合并子智能体（专家 id：${id}）。`,
          `读 ${join(base, 'references')} 下本轮新增的结论文件，做三件事：`,
          `① 合并重复结论，保留数字最完整的一条；`,
          `② 标出互相冲突的说法，写成「冲突：A 说…（来源）vs B 说…（来源）」；`,
          `③ 输出 ${join(base, 'references', '00-合并摘要.md')}：结论速查 + 冲突清单 + 资料缺口。`,
          `只改这一份文件，不要动已有结论文件。`,
        ].join('\n')
        const parts = [
          `并发派发（用 subagent 工具一次发出 ${prompts.length} 个，不要串行、不要等一个再发下一个）：`,
          ...prompts.map((prompt, index) => `
--- 子任务 ${index + 1} ---
${prompt}`),
          `
--- 合并（等全部返回后再发 1 个）---
${mergePrompt}`,
          `
注意：子智能体之间不要写同一个文件；全部返回后调 expert_record 记每步进度。`,
        ]

        const shouldRun = args.run !== false && typeof hooks.runTasks === 'function'
        if (!shouldRun) {
          return { text: parts.join('\n'), expert: id, count: prompts.length }
        }

        const tasks = picked.map((step, index) => ({ step: step.index, text: step.text, prompt: prompts[index] }))
        const results = await hooks.runTasks(tasks, exec, id)
        if (results && results.locked) {
          return {
            text: `没有派发：这位专家已经有一轮调研在跑（从 ${results.runningSince} 开始）。等它结束再来，免得两个子会话同时写同一份进度记录。`,
            expert: id,
            count: 0,
          }
        }
        const records = []
        const lines = []
        for (const result of results) {
          const unfinished = !result.error && looksUnfinished(result.text)
          const ok = !result.error && !unfinished
          const summary = result.error
            ? `未完成：${result.error}`
            : unfinished
              ? `未完成（子会话自己说做不了）：${String(result.text).split('\n').slice(0, 4).join(' ')}`
              : `结论摘要：${result.text.split('\n').slice(0, 6).join(' ')}`
          records.push({ step: result.step, status: ok ? 'done' : 'blocked', summary: summary.slice(0, 600), at: new Date().toISOString() })
          lines.push(
            ok
              ? `第 ${result.step} 步完成（${Math.round(result.ms / 1000)} 秒，会话 ${result.sessionId.slice(0, 24)}…）`
              : result.error
                ? `第 ${result.step} 步失败：${result.error}`
                : `第 ${result.step} 步没做成：子会话说它没有可用的工具或做不了（正文已记进 survey）`,
          )
        }
        const okCount = results.filter((result) => !result.error && !looksUnfinished(result.text)).length
        const merged = records.filter((record) => record.status === 'done').map((record) => record.summary).join('\n')
        await library.updateSurvey(id, {
          records: [
            ...expert.survey.records,
            ...records,
          ],
          ...(merged ? { steps: expert.survey.steps.map((step) => (
            records.some((record) => record.step === step.index && record.status === 'done') ? { ...step, done: true } : step
          )) } : {}),
        })
        await library.appendTrace({
          session: sessionIdOf(exec),
          kind: 'subagent',
          expert: id,
          chars: merged.length,
          // 记下这批子会话，面板据此把「插件开的会话」挂回发起它的对话。
          children: results.map((result) => result.sessionId).filter(Boolean),
        })
        return {
          text: [
            `已真派发 ${tasks.length} 个步骤：完成 ${okCount}，失败 ${tasks.length - okCount}。`,
            ...lines,
            '',
            `合并提示（等全部结束后再发 1 个）：`,
            mergePrompt,
          ].join('\n'),
          expert: id,
          count: okCount,
        }
      },
    },

    {
      name: 'expert_find',
      description: '按关键词在专家库的资料索引里查资料。命中返回资料名与路径；没命中返回 missing: true 和选项，提示先声明库里没有，再按通用知识或联网回答并标注来源。',
      parameters: objectSchema(
        {
          query: { type: 'string', description: '要查什么，例如 行高、一致性、LoRA' },
          expert: { type: 'string', description: '限定某个专家 id；不填则查全部专家' },
        },
        ['query'],
      ),
      output: { schema: findValueSchema, render: renderText },
      async execute(args, exec) {
        const tokens = tokenize(args.query)
        if (tokens.length === 0) {
          return { text: '请给一个关键词再查。', count: 0, missing: true }
        }
        const ids = args.expert ? [assertExpertId(args.expert)] : await library.listExpertIds()
        const hits = []
        const seen = new Set()
        // 先走资料级向量检索：不分专家、不打分到「哪位专家」，直接找最像的资料。
        // 检索不可用（模型缺失/首次加载失败）时静默退回关键词路径。
        let confidence = null
        try {
          const semantic = await hooks.retrieve?.(args.query, { expert: args.expert, k: 5 })
          if (semantic) {
            confidence = { lowConfidence: semantic.lowConfidence, close: semantic.close, top1: semantic.top1, top2: semantic.top2, mode: semantic.mode ?? null }
            // 自检：把这次检索的结果与风险标记落盘，供面板「自检」看。
            await recordRetrieval(library.root, {
              session: String(exec?.agent?.session?.id ?? ''),
              query: args.query,
              expert: args.expert ?? null,
              mode: semantic.mode ?? null,
              top: (semantic.all ?? semantic.top ?? []).slice(0, 5).map((doc) => ({
                expert: doc.expert,
                title: doc.title,
                rel: doc.rel,
                score: doc.score,
              })),
            })
          }
          for (const doc of semantic?.top ?? []) {
            if (args.expert && doc.expert !== args.expert) continue
            const expert = await library.readExpert(doc.expert).catch(() => null)
            const key = realKeyOf(`${library.expertDir(doc.expert)}/${doc.rel}`)
            if (seen.has(key)) continue
            seen.add(key)
            hits.push({
              expert: doc.expert,
              skillName: expert?.skillName ?? `expert-${doc.expert}`,
              title: doc.title,
              name: doc.title,
              score: doc.score,
              why: doc.summary ? `${doc.summary}（相似度 ${doc.score.toFixed(3)}）` : `相似度 ${doc.score.toFixed(3)}`,
              files: [`${library.expertDir(doc.expert)}/${doc.rel}`.replace(/\\/g, '/')],
            })
          }
        } catch (err) {
          // 落一条失败记录：静默降级是上一次排查最大的障碍（2026-11-21）。
          await recordRetrievalFailure(library.root, {
            session: String(exec?.agent?.session?.id ?? ''),
            query: args.query,
            expert: args.expert ?? null,
            error: err instanceof Error ? err.message : String(err),
          })
        }
        // 语义已命中就不再拿主题/索引行补位：那两条只服务「语义为空」的兜底。
        for (const id of (hits.length > 0 ? [] : ids)) {
          const expert = await library.readExpert(id).catch(() => null)
          if (!expert) continue
          for (const topic of expert.topics ?? []) {
            const hay = [topic.title, topic.whenToUse, ...(topic.files ?? [])].join(' ')
            if (!matchesAny(hay, tokens)) continue
            const key = `${id}|${topic.title}`
            if (seen.has(key)) continue
            seen.add(key)
            hits.push({ expert: id, title: topic.title, files: topic.files ?? [] })
          }
          const index = await library.readText(join(library.expertRel(id), 'references', 'index.md')).catch(() => '')
          for (const line of String(index).split('\n')) {
            if (!line.trim().startsWith('|')) continue
            if (!matchesAny(line, tokens)) continue
            const cells = line.split('|').map((part) => part.trim()).filter(Boolean)
            const key = realKeyOf(String(cells[1] ?? '').replace(/`/g, '')) || `${id}|row|${line.trim()}`
            if (seen.has(key)) continue
            seen.add(key)
            hits.push({ expert: id, title: cells[0] ?? '', files: [cells[1] ?? ''].filter(Boolean) })
          }
        }
        if (hits.length === 0) {
          await recordMiss(library, queryExpert(args), args.query)
          const forward = await handoffHint(library, queryExpert(args), args.query)
          return {
            text: [
              ...(forward ? [forward.text, ''] : []),
              await missGuidance({ library, expertId: queryExpert(args), query: args.query }),
              '',
              '先问用户选哪个，不要用模型自己的记忆硬编。',
            ].join('\n'),
            count: 0,
            missing: true,
          }
        }
        const lowPct = (() => {
          const scores = hits.map((h) => scoreOf(h)).filter((v) => typeof v === 'number')
          if (scores.length === 0) return null
          return pctOf(Math.max(...scores))
        })()
        hooks.pans?.noteRetrieval(sessionIdOf(exec), { q: args.query, pct: lowPct, hits })
        if (lowPct !== null && lowPct <= TIER_ASK) {
          await recordMiss(library, queryExpert(args), args.query)
          const lowEvidence = lowPct < 60
          const list = hits.slice(0, 3)
          const tips = list.map((hit) => `- [${hit.expert}] ${hit.title}${lowEvidence ? '（相关度低，可能不对口）' : ''}${hit.files[0] ? `\n    读 ${hit.files[0]}` : ''}`)
          return {
            text: [
              scoreLine(lowPct),
              scopeLine(),
              lowEvidence
                ? `档位：≤${TIER_ASK}（未达直出线）。对用户说「没找到足够相关的」，别把这次结果说成库是空的；下面 ${list.length} 条只是可能相关，要不要继续由用户定。`
                : `档位：≤${TIER_ASK}（未达直出线）。先在正文里报这个分数和候选，再问用户要不要继续；要读候选就正常读，别用记忆补。`,
              `候选 ${list.length} 条（只给标题与路径）：`,
              ...tips,
              '这一轮必须把「库内命中度 NN/100、候选几条、选哪条路」写进你的答复；这是你的回复内容，不是系统消息。',
            ].join('\n'),
            count: list.length,
            missing: lowEvidence,
            gated: 'low',
          }
        }
        // 词法回退（没有向量分）：算不出相关度就等于没有「对口」的证据，按 <60 处理。
        const list = hits.slice(0, 3)
        const lines = list.map((hit) => `- [${hit.expert}] ${hit.title}（未算出相关度）${hit.files[0] ? '　' + hit.files[0] : ''}`)
        return { text: [`未算出相关度（按 <60 处理，只给候选标题与路径，不给正文）。`, `候选 ${list.length} 条：`, ...lines].join('\n'), count: list.length, missing: true, gated: 'low' }
      },
    },

    {
      name: 'lookup_expert_knowledge',
      description:
        '在本地领域专家库里查资料，查完再回答。Use when 用户问 AI 生图 / 提示词 / 角色一致性 / AI 短剧 / 阅读器 / 播放器 / 安卓自动化 / DSH 插件 / 界面交互 这类问题，或需要引用本机调研结论时。返回该读哪几份资料（专家、中文名、路径）；库里没有就返回 missing，提示先声明库里没有，再按通用知识或联网回答并标注来源。',
      parameters: objectSchema(
        {
          query: { type: 'string', description: '要查什么，用用户原话里的关键词，例如 行高、一致性、LoRA、分页' },
          expert: { type: 'string', description: '限定某个专家 id；不填则全库查' },
          confirmLow: { type: 'boolean', description: '用户已明确同意继续查时才传 true；低于 60 分时第一次调用不要传' },
        },
        ['query'],
      ),
      output: { schema: findValueSchema, render: renderText },
      async execute(args, exec) {
        const tokens = tokenize(args.query)
        if (tokens.length === 0) {
          return { text: '请给一个关键词再查。', count: 0, missing: true }
        }
        const ids = args.expert ? [assertExpertId(args.expert)] : await library.listExpertIds()
        const hits = []
        const seen = new Set()
        // 先走资料级向量检索（不分专家、不打分到「哪位专家」），失败静默退回关键词。
        let confidence = null
        try {
          const semantic = await hooks.retrieve?.(args.query, { expert: args.expert, k: 5 })
          if (semantic) {
            confidence = { lowConfidence: semantic.lowConfidence, close: semantic.close, top1: semantic.top1, top2: semantic.top2, mode: semantic.mode ?? null }
            // 自检：把这次检索的结果与风险标记落盘，供面板「自检」看。
            await recordRetrieval(library.root, {
              session: String(exec?.agent?.session?.id ?? ''),
              query: args.query,
              expert: args.expert ?? null,
              mode: semantic.mode ?? null,
              top: (semantic.all ?? semantic.top ?? []).slice(0, 5).map((doc) => ({
                expert: doc.expert,
                title: doc.title,
                rel: doc.rel,
                score: doc.score,
              })),
            })
          }
          for (const doc of semantic?.top ?? []) {
            if (args.expert && doc.expert !== args.expert) continue
            const expert = await library.readExpert(doc.expert).catch(() => null)
            const key = realKeyOf(`${library.expertDir(doc.expert)}/${doc.rel}`)
            if (seen.has(key)) continue
            seen.add(key)
            hits.push({
              expert: doc.expert,
              skillName: expert?.skillName ?? `expert-${doc.expert}`,
              name: doc.title,
              why: doc.summary ? `${doc.summary}（相似度 ${doc.score.toFixed(3)}）` : `相似度 ${doc.score.toFixed(3)}`,
              files: [`${library.expertDir(doc.expert)}/${doc.rel}`.replace(/\\/g, '/')],
            })
          }
        } catch (err) {
          // 与上面同一条：静默降级必须留痕（2026-11-21 排查事故）。
          await recordRetrievalFailure(library.root, {
            session: String(exec?.agent?.session?.id ?? ''),
            query: args.query,
            expert: args.expert ?? null,
            error: err instanceof Error ? err.message : String(err),
          })
        }
        for (const id of (hits.length > 0 ? [] : ids)) {
          const expert = await library.readExpert(id).catch(() => null)
          if (!expert) continue
          const topics = expert.topics ?? []
          for (const topic of topics) {
            const hay = [topic.title, topic.whenToUse, ...(topic.files ?? [])].join(' ')
            if (!matchesAny(hay, tokens)) continue
            const key = realKeyOf((topic.files ?? [])[0] ? join(library.expertDir(id), (topic.files ?? [])[0]) : `topic:${id}:${topic.id ?? topic.title}`)
            if (seen.has(key)) continue
            seen.add(key)
            hits.push({
              expert: id,
              skillName: expert.skillName,
              name: topic.title,
              why: topic.whenToUse ?? '',
              files: (topic.files ?? []).slice(0, 3).map((rel) => `${library.expertDir(id)}/${rel}`.replace(/\\/g, '/')),
            })
          }
          const index = await library.readText(join(library.expertRel(id), 'references', 'index.md')).catch(() => '')
          for (const line of String(index).split('\n')) {
            if (!line.trim().startsWith('|') || !matchesAny(line, tokens)) continue
            const cells = line.split('|').map((part) => part.trim()).filter(Boolean)
            if (cells.length < 2) continue
            const rel = (cells[1].match(/`([^`]+)`/) ?? [])[1] ?? cells[1]
            const key = realKeyOf(join(library.expertDir(id), rel)) || `${id}|r|${cells[0]}\u0000${cells[1]}`
            if (seen.has(key)) continue
            seen.add(key)
            hits.push({
              expert: id,
              skillName: expert.skillName,
              name: cells[0],
              why: cells[2] ?? '',
              files: [`${library.expertDir(id)}/${rel.replace(/\\/g, '/')}`],
            })
          }
        }
        if (hits.length === 0) {
          await recordMiss(library, queryExpert(args), args.query)
          const forward = await handoffHint(library, queryExpert(args), args.query)
          return {
            text: [
              ...(forward ? [forward.text, ''] : []),
              await missGuidance({ library, expertId: queryExpert(args), query: args.query }),
              '',
              '先问用户选哪个，不要用模型自己的记忆硬编。',
            ].join('\n'),
            count: 0,
            missing: true,
          }
        }
        // 交付口径唯一：显示、return.count、trace.hits 都从这一个数组出（去重后、截断到 8 条）。
        const delivered = hits.slice(0, 8)
        // 匹配度、档位、候选必须同源：一律按本次交付的候选重算 top1。
        // 否则限定 expert 时，会出现「候选最高 0.66，却显示全库 top1 换算的 97 分」。
        const deliveredScores = delivered.map((h) => scoreOf(h)).filter((v) => typeof v === 'number')
        confidence = deliveredScores.length
          ? { ...(confidence ?? { mode: 'vector' }), top1: Math.max(...deliveredScores) }
          : confidence ? { ...confidence, top1: null, lowConfidence: true } : null
        await trace(
          {
            kind: 'lookup',
            expert: queryExpert(args) || delivered[0]?.expert || '',
            hits: delivered.length,
            mode: confidence?.mode ?? null,
            top1: typeof confidence?.top1 === 'number' ? Number(confidence.top1.toFixed(4)) : null,
            experts: [...new Set(delivered.map((h) => h.expert))].slice(0, 5),
            reminded: remindedRecently(sessionIdOf(exec)),
          },
          exec,
        )
        // 低于 60 分且用户还没点头：只回分数与一句话，不发候选，从机制上禁止直接作答。
        const lowPct = (() => {
          if (!confidence || confidence.mode !== 'vector' || !Number.isFinite(confidence.top1)) return null
          return pctOf(confidence.top1)
        })()
        hooks.pans?.noteRetrieval(sessionIdOf(exec), { q: args.query, pct: lowPct, hits: delivered })
        if (lowPct !== null && lowPct <= TIER_ASK) {
          await trace(
            {
              kind: 'lookup',
              expert: queryExpert(args) || delivered[0]?.expert || '',
              hits: 0,
              mode: confidence?.mode ?? null,
              top1: Number(confidence.top1.toFixed(4)),
              experts: [...new Set(delivered.map((h) => h.expert))].slice(0, 5),
              reminded: remindedRecently(sessionIdOf(exec)),
              gated: 'low',
            },
            exec,
          )
          const lowEvidence = lowPct < 60
          const list = delivered.slice(0, 3)
          const tips = list.map((hit) => `- [${hit.expert}] ${hit.name}${lowEvidence ? '（相关度低，可能不对口）' : ''}${hit.files[0] ? `\n    读 ${hit.files[0]}` : ''}`)
          return {
            text: [
              scoreLine(lowPct),
              scopeLine(),
              lowEvidence
                ? `档位：≤${TIER_ASK}（未达直出线）。对用户说「没找到足够相关的」，别把这次结果说成库是空的；下面 ${list.length} 条只是可能相关，要不要继续由用户定。`
                : `档位：≤${TIER_ASK}（未达直出线）。先在正文里报这个分数和候选，再问用户要不要继续；要读候选就正常读，别用记忆补。`,
              `候选 ${list.length} 条（只给标题与路径）：`,
              ...tips,
              '这一轮必须把「库内命中度 NN/100、候选几条、选哪条路」写进你的答复；这是你的回复内容，不是系统消息。',
            ].join('\n'),
            count: list.length,
            missing: lowEvidence,
            gated: 'low',
          }
        }
        const lines = []
        for (const hit of delivered) {
          lines.push(`- [${hit.expert}] ${hit.name}${hit.why ? `（${hit.why}）` : ''}`)
          for (const file of hit.files) lines.push(`    读 ${file}`)
          lines.push(`    技能 ${hit.skillName}`)
        }
        const matchNote = matchScoreNote(confidence)
        if (!matchNote) {
          // 词法回退：算不出相关度就按 <60 处理，只给最多 3 条候选、不给正文。
          const list = delivered.slice(0, 3)
          const tips = list.map((hit) => `- [${hit.expert}] ${hit.name}（未算出相关度）${hit.files[0] ? `\n    读 ${hit.files[0]}` : ''}`)
          return {
            text: ['未算出相关度（按 <60 处理，只给候选标题与路径，不给正文）。', `候选 ${list.length} 条：`, ...tips].join('\n'),
            count: list.length,
            missing: true,
            gated: 'low',
          }
        }
        const note = [matchNote, tierNote(confidence), confidenceNote(confidence)].filter(Boolean).join('\n')
        return {
          text: [note, '找到相关资料。', `命中 ${delivered.filter((h) => (scoreOf(h) ?? 0) >= HIT_MIN).length} 条（相似度≥${HIT_MIN} 的候选；与下面列出的 ${delivered.length} 条不是一回事，目录也算一条）；本轮读了哪几份才算有效命中，回答里写「匹配度 NN/100、命中 N 条」两行，再写结论。`, ...lines].filter(Boolean).join('\n'),
          count: delivered.length,
          missing: false,
        }
      },
    },

    {
      name: 'expert_rule_read',
      description:
        '读取入库标准全文并拿到读取凭据。任何要把资料写进专家库的操作，都必须先调用它；返回的 id 填进入库调用的 ruleReadId。标准换版后要重新读。',
      parameters: objectSchema({}, []),
      output: { schema: textValueSchema, render: renderText },
      async execute(args, exec) {
        const rule = await readRule(library)
        return {
          text: [
            `标准：${rule.rel}`,
            `版本：${rule.version}`,
            `读取凭据：${rule.id}（本次流程有效，1 小时内使用）`,
            '',
            rule.text,
          ].join('\n'),
          readId: rule.id,
          version: rule.version,
          rel: rule.rel,
        }
      },
    },

    {
      name: 'research_plan',
      description:
        '登记一次调研：写清目标、必答点和打算查的方向。串行模式拦下派发后，用它在会话里登记，再一步一步查。返回库里相近的资料（先读，别重复查）、已有结论和下一步该查什么；目标与库里资料高度重合会被拒，除非 increment 写清补什么。',
      parameters: objectSchema(
        {
          goal: { type: 'string', description: '要回答的问题，一句话' },
          questions: {
            type: 'array',
            description: '必答点：回答到哪几条才算查完',
            items: {
              type: 'object',
              properties: { text: { type: 'string' }, required: { type: 'boolean' } },
            },
          },
          angles: { type: 'array', description: '打算查的方向（关键词、专家或来源）', items: { type: 'string' } },
          increment: { type: 'string', description: '库里已有相近资料时必填：在它基础上新增或推翻什么' },
        },
        ['goal'],
      ),
      output: { schema: researchValueSchema, render: renderText },
      async execute(args, exec) {
        const session = sessionIdOf(exec)
        const existing = await loadPlan(library.root, session)
        if (existing && existing.status === 'open') {
          const next = nextSteps(existing)
          return {
            text: [
              `已经有一个在开的调研：${existing.goal}`,
              `进度：${next.covered.length}/${(existing.questions || []).length} 个必答点，已回填 ${(existing.notes || []).length} 条结论`,
              next.suggestions.length ? ['下一步：', ...next.suggestions.map((s) => `- ${s}`)].join('\n') : '必答点都齐了，可以整理成四节资料入库。',
              '要换题先把它结案（入库会自动结案）。',
            ].join('\n'),
            planId: existing.id,
          }
        }
        const { plan, dupes } = await createResearchPlan(library.root, {
          sessionId: session,
          goal: args.goal,
          questions: args.questions,
          angles: args.angles,
          increment: args.increment,
        })
        await trace({ kind: 'research-plan', goal: plan.goal, questions: plan.questions.length }, exec)
        const next = nextSteps(plan)
        const similar = (await findSimilar(library.root, plan.goal, { limit: 3 })).slice(0, 3)
        return {
          text: [
            `已登记：${plan.goal}（编号 ${plan.id}）`,
            plan.questions.length
              ? `必答点：${plan.questions.map((q) => `${q.id} ${q.text}`).join('；')}`
              : '没写必答点：建议至少写 2–3 条，否则「查完没查完」没法判。',
            similar.length
              ? ['库里相近的资料（先读，别重复查）：', ...similar.map((item) => `- ${item.rel}（相似度 ${item.score.toFixed(2)}）`)].join('\n')
              : '库里没有相近资料，可以直接从一手来源查。',
            next.suggestions.length ? ['下一步：', ...next.suggestions.map((s) => `- ${s}`)].join('\n') : '',
            '每查完一段调 research_note 回填结论与来源；要继续查之前调 research_next 看还缺什么。入库时会检查必答点覆盖。',
          ]
            .filter(Boolean)
            .join('\n'),
          planId: plan.id,
          dupes: dupes.length,
        }
      },
    },

    {
      name: 'research_note',
      description:
        '把刚查到的一条结论回填到在开的调研：结论一句话、来源（库内文件可带行号、链接或作者+年份）、作用（覆盖必答点 / 排除一个方向 / 与已有结论冲突 / 只是新增线索）。回填后告诉你还缺什么、下一步查什么。',
      parameters: objectSchema(
        {
          conclusion: { type: 'string', description: '结论一句话，写清楚查到了什么' },
          source: { type: 'string', description: '来源：库内文件（可带行号）、http(s) 链接，或作者与年份' },
          effect: { type: 'string', enum: ['cover', 'exclude', 'conflict', 'new'], description: '这条结论起什么作用，默认 new' },
          covers: { type: 'array', description: '覆盖了哪几个必答点（写 q1/q2 或必答点原文）', items: { type: 'string' } },
        },
        ['conclusion', 'source'],
      ),
      output: { schema: researchValueSchema, render: renderText },
      async execute(args, exec) {
        const session = sessionIdOf(exec)
        const plan = await loadPlan(library.root, session)
        if (!plan) throw new Error('还没登记调研：先调 research_plan 写清目标与必答点，再回填结论。')
        const byText = new Map((plan.questions || []).map((q) => [q.text, q.id]))
        const covers = (Array.isArray(args.covers) ? args.covers : [])
          .map((item) => (byText.has(String(item).trim()) ? byText.get(String(item).trim()) : String(item).trim()))
          .filter((id) => (plan.questions || []).some((q) => q.id === id))
        const { note, next } = await addNote(library.root, session, { ...args, covers })
        await trace({ kind: 'research-note', effect: note.effect, covers: note.covers.length }, exec)
        const label = { cover: '覆盖必答点', exclude: '排除一个方向', conflict: '与已有结论冲突', new: '新增线索' }[note.effect]
        return {
          text: [
            `已回填 ${note.id}：${note.conclusion}`,
            `作用：${label}${note.covers.length ? `（${note.covers.join('、')}）` : ''}`,
            `进度：${next.covered.length}/${(plan.questions || []).length} 个必答点`,
            next.suggestions.length ? ['下一步：', ...next.suggestions.map((s) => `- ${s}`)].join('\n') : '必答点齐了：整理成四节资料，调 expert_ingest 入库。',
            next.excluded.length ? `已排除，别再查：${next.excluded.join('；')}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
          effect: note.effect,
          covered: next.covered.length,
        }
      },
    },

    {
      name: 'research_next',
      description: '看这次调研还缺什么、下一步该查什么：按已回填的结论算出已覆盖/未覆盖的必答点、冲突项与被排除的方向。',
      parameters: objectSchema({}, []),
      output: { schema: researchValueSchema, render: renderText },
      async execute(_args, exec) {
        const session = sessionIdOf(exec)
        const plan = await loadPlan(library.root, session)
        if (!plan) throw new Error('还没登记调研：先调 research_plan 写清目标与必答点。')
        const next = nextSteps(plan)
        const lines = [
          `调研：${plan.goal}`,
          `必答点 ${next.covered.length}/${(plan.questions || []).length} 已覆盖；回填 ${(plan.notes || []).length} 条结论。`,
        ]
        if (next.requiredLeft.length) lines.push(['还缺：', ...next.requiredLeft.map((q) => `- ${q}`)].join('\n'))
        if (next.conflicts.length) lines.push(['冲突未决：', ...next.conflicts.map((c) => `- ${c}`)].join('\n'))
        if (next.excluded.length) lines.push(`别再查：${next.excluded.join('；')}`)
        if (next.suggestions.length) lines.push(['下一步：', ...next.suggestions.map((s) => `- ${s}`)].join('\n'))
        if (next.done) lines.push('必答点都覆盖了：按四节模板写成资料，调 expert_ingest 入库（入库会自动结案）。')
        return { text: lines.join('\n'), covered: next.covered.length, uncovered: next.requiredLeft.length }
      },
    },

    {
      name: 'expert_ingest',
      description:
        '把一份资料（目录或文件）搬进某个专家并登记：读取标题与首段，写进索引与清单，原位置不再保留。入库前必须先调用 expert_rule_read 取到入库标准全文，并在 review 里写清用途、依据来源、可复用性；没读、读的是旧版、审查理由太短或正文缺首段/参考文献都会被拦下。',
      parameters: objectSchema(
        {
          expert: { type: 'string', description: '专家 id，例如 ai-image；不填时由插件按资料内容自己判断归哪位专家，判断不了会拒绝入库' },
          source: { type: 'string', description: '资料目录或文件的绝对路径' },
          topic: { type: 'string', description: '归到哪个主题（标题或 id）；不填则放进「未归类」' },
          title: { type: 'string', description: '资料名（中文，显示用）；不填取正文第一行 # 标题或目录名' },
          slug: { type: 'string', description: '英文目录名，例如 prompt-weighting_20261113；不填按标题生成' },
          useWhen: { type: 'string', description: '什么时候该读这份资料；不填按标题生成一句' },
          summary: { type: 'string', description: '一句话结论；不填取首段首句' },
          ruleReadId: { type: 'string', description: 'expert_rule_read 返回的读取凭据；不填会被拦下' },
          review: { type: 'string', description: '审查理由（至少 40 字）：这份资料解决什么问题、依据哪些来源、能怎么复用' },
          increment: { type: 'string', description: '库里已有相近资料时必填：在它基础上新增或推翻什么；没有就引用已有资料' },
          override: { type: 'string', description: '指定的专家和插件判断不一致时必填：写清为什么改到这一位（至少 10 字）' },
        },
        ['source', 'ruleReadId', 'review'],
      ),
      output: { schema: textValueSchema, render: renderText },
      async execute(args, exec) {
        const session = sessionIdOf(exec)
        // 先把闸门的话说完（没读标准、理由太短、结构或来源不合规），再谈「归哪一类」；否则分类理由会盖住真正的拦截原因。
        let decided = { expert: args.expert, judged: null, overridden: false }
        let earlyText = ''
        if (args.ruleReadId) {
          // 闸门要判全文：参考文献在文末，截断后就只剩「缺节」「没有可定位来源」的误报。
          earlyText = await readSourceText(args.source, { limit: 0 })
          const gate = await checkGate(library, { ruleReadId: args.ruleReadId, review: args.review }, earlyText)
          if (!gate.ok)
            throw new Error(
              '入库被拦下：' + gate.missing.join('；') + '。标准在 ' + RULE_REL + '（当前版本 ' + gate.version + '）',
            )
          // 判类只看开头 2000 字，省一次检索；判全文没有必要。
          const probe = earlyText.slice(0, 2000)
          const verdict = hooks.judge && probe ? await hooks.judge(probe).catch(() => null) : null
          try {
            decided = decideExpert({ provided: args.expert, verdict, override: args.override, doc: docFacts(earlyText) })
          } catch (error) {
            // 判不出归属：登记「刚给过候选」，用户接下来回「2」「选 B」就算同意建，不必再补一句「可以」。
            if (/建议 id/.test(String(error.message))) noteCreateOffer(session, 5)
            throw error
          }
        }
        await checkBeforeIngest(library.root, session, {
          title: args.title,
          summary: args.summary,
          increment: args.increment,
        })
        const result = await ingestSource(library, {
          ...args,
          expert: decided.expert,
          gate: { ruleReadId: args.ruleReadId, review: args.review },
        })
        await closePlan(library.root, session, { path: result.path }).catch(() => {})
        await trace(
          {
            kind: 'ingest',
            expert: result.expert,
            path: result.path,
            chars: result.summary.length,
            auto: result.autoFields,
            judge: decided.judged
              ? {
                  expert: decided.judged.expert,
                  score: Number(decided.judged.score.toFixed(3)),
                  margin: Number(decided.judged.margin.toFixed(3)),
                  confident: decided.judged.confident,
                }
              : null,
            overridden: decided.overridden || false,
            override: decided.reason || '',
          },
          exec,
        )
        const flags = result.autoFields.length > 0 ? `（自动推断：${result.autoFields.join('、')}）` : ''
        const action = result.existed ? '已在清单里，只补了索引行' : result.moved ? '已搬进专家库并登记' : '已登记'
        return {
          text: [
            `${action}：${result.title}${flags}`,
            `专家：${result.expert}　主题：${result.topic}`,
            `库内路径：${result.path}`,
            `一句话：${result.summary}`,
            '',
            '要看效果：expert_list 看阶段与数量，面板「有什么资料」看清单。',
          ].join('\n'),
          expert: result.expert,
          count: 1,
        }
      },
    },

    {
      name: 'expert_status',
      description: '读取某个专家的当前状态：计划目标、步骤完成情况、最近进度记录。',
      parameters: objectSchema({ expert: { type: 'string', description: '专家 id' } }, ['expert']),
      output: { schema: textValueSchema, render: renderText },
      async execute(args, exec) {
        const id = assertExpertId(args.expert)
        const expert = await library.readExpert(id)
        const steps = expert.survey.steps.map((step) => `${step.done ? '[x]' : '[ ]'} ${step.index}. ${step.text}`)
        const records = expert.survey.records.slice(-8).map((record) => `- ${record.step} ${record.status}：${record.note}（${record.at}）`)
        const lines = [
          `专家：${id}（${expert.title}）`,
          `状态：${expert.status}　模式：${expert.mode}　技能名：${expert.skillName}`,
          `目标：${expert.survey.goal || '（未设置）'}`,
          '',
          '步骤：',
          ...(steps.length > 0 ? steps : ['（未设置）']),
          '',
          '最近记录：',
          ...(records.length > 0 ? records : ['（无）']),
        ]
        return { text: lines.join('\n'), expert: id }
      },
    },
    {
      name: 'expert_source',
      description:
        '列某位专家登记的源码与资料路径（按可信度 S>A>B>C>D 排序）。源码只登记路径不复制，回答前先看有没有 S 级源码可以直接照着做。Use when 要照现成代码实现、或需要判断「这件事我们有没有做过」。',
      parameters: objectSchema(
        {
          expert: { type: 'string', description: '专家 id，例如 ai-image' },
          level: { type: 'string', enum: ['S', 'A', 'B', 'C', 'D'], description: '只看某一级；不填列全部' },
        },
        ['expert'],
      ),
      output: { schema: textValueSchema, render: renderText },
      async execute(args) {
        const id = assertExpertId(args.expert)
        const expert = await library.readExpert(id).catch(() => null)
        if (!expert) return { text: `没有这位专家：${id}` }
        const all = sourcesOf(expert)
        const rows = args.level ? all.filter((item) => item.level === args.level) : all
        if (rows.length === 0) {
          return { text: `${expert.title}（${id}）还没有登记源码或资料路径。`, expert: id, count: 0 }
        }
        const byLevel = {}
        for (const row of rows) byLevel[row.level] = (byLevel[row.level] ?? 0) + 1
        const head = Object.keys(byLevel).map((lv) => `${lv} ${byLevel[lv]}`).join(' · ')
        return {
          text: [
            `${expert.title}（${id}）登记了 ${rows.length} 条：${head}`,
            '',
            renderSources(rows),
            '',
            '用法：S 级是本人确认过的自有项目源码，可以直接照着做；A 级是复用过的第三方；B 级只存档不作依据；C 是文档与调研；D 是推测，引用时必须说明「未验证」。',
          ].join('\n'),
          expert: id,
          count: rows.length,
        }
      },
    },

    {
          name: 'expert_pending',
          description:
            '读取或完成「缺口处置待办」：用户在面板上标了「回收 / 去查」的事会排进队列，用这个工具取出来做，做完标记完成。回收＝把已有人做过的产出整理成一条方法；去查＝按该专家的调研计划去查。',
          parameters: objectSchema(
            {
              action: { type: 'string', enum: ['list', 'done'], description: 'list 取待办；done 标完成' },
              id: { type: 'string', description: 'done 时必填，待办 id（专家|主题|动作）' },
            },
            ['action'],
          ),
          output: { schema: textValueSchema, render: renderText },
          async execute(args) {
            if (args.action === 'done') {
              const result = await finishPending(library.root, String(args.id ?? ''))
              if (!result.ok) return { text: result.error }
              return {
                text: `已完成：${result.item.expert} · ${result.item.title}（${result.item.action}）`,
                expert: result.item.expert,
              }
            }
            const rows = await listPending(library.root, 'queued')
            if (rows.length === 0) return { text: '没有待办的缺口处置。', count: 0 }
            const lines = rows.map(
              (row, index) =>
                `${index + 1}. [${row.action === 'recover' ? '回收' : '去查'}] ${row.expert} · ${row.title}（id ${row.id}）`,
            )
            return {
              text: [
                `共 ${rows.length} 件待办：`,
                ...lines,
                '',
                '做法：回收 → 找到那次会话的产出，整理成 references/methods/ 下一条方法（写清来源会话与验证程度）；去查 → 用 expert_next 取该专家的下一步，查完用 expert_record 写回。做完调 expert_pending({ action: "done", id }) 标记。',
              ].join('\n'),
              count: rows.length,
            }
          },
        },
    {
      name: 'expert_check_answer',
      description:
        '回答定稿前自检引用：把草稿正文（可再传 citations 路径）传进来，返回硬错误（引用了不存在的文件、只写文件名且库里找不到）与提示（本轮没读过的引用、同名多份）。不发送任何内容、不改任何文件；结论与原文是否相反、数值是否一致仍需人工核对。',
      parameters: objectSchema(
        {
          answer: { type: 'string', description: '回答草稿正文' },
          citations: { type: 'array', items: { type: 'string' }, description: '要引用的文件路径或文件名（可选）' },
          readPaths: { type: 'array', items: { type: 'string' }, description: '本轮实际读过的文件路径（可选，用于判断是否凭记忆引用）' },
        },
        ['answer'],
      ),
      output: { schema: textValueSchema, render: renderText },
      async execute(args) {
        const ids = await library.listExpertIds()
        const byBare = new Map()
        const walk = (dir) => {
          let entries = []
          try {
            entries = fs.readdirSync(dir, { withFileTypes: true })
          } catch {
            return
          }
          for (const entry of entries) {
            const full = join(dir, entry.name)
            if (entry.isDirectory()) walk(full)
            else byBare.set(entry.name, [...(byBare.get(entry.name) ?? []), full.replace(/\\/g, '/')])
          }
        }
        for (const id of ids) walk(join(library.expertDir(id), 'references'))
        const result = checkAnswer({
          answer: String(args.answer ?? ''),
          citations: Array.isArray(args.citations) ? args.citations : [],
          readPaths: Array.isArray(args.readPaths) ? args.readPaths : [],
          exists: (p) => {
            try {
              return fs.existsSync(p)
            } catch {
              return false
            }
          },
          resolveBare: (name) => byBare.get(name) ?? [],
        })
        const lines = [
          result.ok ? '引用自检通过（只查了文件是否存在，内容对不对要你自己核）。' : '引用自检发现硬错误，先改再发：',
          ...result.hardErrors.map((e) => `- ${e}`),
        ]
        if (result.warnings.length > 0) {
          lines.push('', '提示（不拦，但建议处理）：', ...result.warnings.map((w) => `- ${w}`))
        }
        return { text: lines.join('\n'), ok: result.ok, hardErrors: result.hardErrors.length, warnings: result.warnings.length }
      },
    },
    {
      name: 'expert_experience_candidate',
      description:
        '显式管理待复核的领域经验候选，不是入库工具：propose 把已由用户验收或确认失败的工作单存进独立候选区；list/get 查看；revise 按修订号改草稿或退回稿；submit 送审；return 凭理由退回修订；export 只给库外复核批准过的候选另写独立副本，供人工再交 expert_ingest 审核登记。候选区由插件根目录下的隐藏本地文件 .experience-candidates.local.json 把当前专家库显式关联到库外已批准的绝对目录，工具与复核 CLI 共用这份配置；不按位置或名称推测其他库，不读单独的候选区环境变量；未配置、映射不安全或当前库未关联时不读写、不创建目录。批准只能由库外复核入口记录，须绑定实际审阅版本；本工具任何 action 都不会批准、写入正式专家库或触发检索收录，也不自动收集对话。导出回执仅在副本仍存在且内容哈希与批准版本一致时给可用路径；搬走后重试不重建、不返回假路径。候选字段：title、problem、environment、method、whyEffective、failureConditions、verificationEvidence、acceptanceSource、sourceDate、increment、outcome（success|failure），失败经验另须带定位线索的 failureRecord。验收出处须指向用户明确批准或验收的原记录，模型自报不算。相对旧资料无新增、含敏感信息或只是临时流水的不收。',
      parameters: objectSchema(
        {
          action: { type: 'string', enum: ['propose', 'list', 'get', 'revise', 'return', 'submit', 'export'], description: '要做的候选操作' },
          id: { type: 'string', description: '候选编号 exp-…（除 propose/list 外需要）' },
          fields: {
            type: 'object',
            description: 'propose 的完整工作单',
            properties: {
              title: { type: 'string', description: '标题，写成可查的问题或结论' },
              problem: { type: 'string', description: '具体问题' },
              environment: { type: 'string', description: '适用环境、版本或约束' },
              method: { type: 'string', description: '可复用做法与关键步骤' },
              whyEffective: { type: 'string', description: '为何有效及机制' },
              failureConditions: { type: 'string', description: '何时失效、不适用或需停手' },
              verificationEvidence: { type: 'string', description: '实测、复现或验真证据' },
              acceptanceSource: { type: 'string', description: '用户明确批准或验收的可定位原记录，不是模型自报' },
              sourceDate: { type: 'string', description: '出处日期 YYYY-MM-DD' },
              increment: { type: 'string', description: '相对旧资料新增的结论、条件或反例；无增量不收' },
              outcome: { type: 'string', enum: ['success', 'failure'], description: '成功经验或失败经验' },
              failureRecord: { type: 'string', description: '失败经验必填：带可核定位线索的失败记录；成功经验可省' },
            },
            additionalProperties: false,
          },
          changes: {
            type: 'object',
            description: 'revise 要改的字段，键同 fields；只能改草稿或退回稿',
            properties: {
              title: { type: 'string' },
              problem: { type: 'string' },
              environment: { type: 'string' },
              method: { type: 'string' },
              whyEffective: { type: 'string' },
              failureConditions: { type: 'string' },
              verificationEvidence: { type: 'string' },
              acceptanceSource: { type: 'string' },
              sourceDate: { type: 'string' },
              increment: { type: 'string' },
              outcome: { type: 'string', enum: ['success', 'failure'] },
              failureRecord: { type: 'string' },
            },
            additionalProperties: false,
          },
          expectedRevision: { type: 'integer', minimum: 1, description: 'revise 时的修订号，取自 get/propose，防覆盖他人修改' },
          reason: { type: 'string', description: 'revise 可附说明；return 必填具体退回理由' },
          status: { type: 'string', enum: ['draft', 'pending', 'returned', 'approved', 'exported'], description: 'list 可选的状态过滤' },
        },
        ['action'],
      ),
      output: { schema: textValueSchema, render: renderText },
      async execute(args, exec) {
        try {
          return await runCandidateAction(
            library.root,
            String(args.action ?? ''),
            { id: args.id, fields: args.fields, changes: args.changes, expectedRevision: args.expectedRevision, reason: args.reason, status: args.status },
            { sessionId: sessionIdOf(exec), configPath: hooks.configPath },
          )
        } catch (error) {
          if (error?.code !== 'CANDIDATE_STORE_UNAVAILABLE') throw error
          return { text: `不能读写经验候选：${error.message}`, unavailable: true }
        }
      },
    },
  ]
}

// 首版公式（开发版）：p_hit = 1/(1+exp(a + b*s1))，s1 = 整篇余弦最高分。
// 2026-11-24 按板顶 60/80 重锚定：s=0.62 → 60 分、s=0.66 → 80 分（a=-14.7974, b=24.5207）；
// 原拟合 -10.54/17.05 对应的 60/80 实际是 0.642/0.699，与用户定义的档位不一致，故改锚定点。
// 只表示「检索到的资料像不像」，不表示答案正确；词法回退与无结果一律不显示（用户 2026-11-28：不要把「未评估」这类占位词露出来）。
// 2.5.1：低分段改直线。0.62 以上仍是原 logistic（保住 60/80 两个锚点），
// 0.40–0.62 线性到 0–60，20 分以下的「像没找到」不再把中间态压成个位数。
export function pctOf(top1) {
  if (!Number.isFinite(top1)) return null
  const p = top1 >= 0.62
    ? 1 / (1 + Math.exp(14.7974 - 24.5207 * top1))
    : top1 <= 0.40 ? 0 : ((top1 - 0.40) / 0.22) * 0.6
  return Math.max(0, Math.min(100, Math.round(p * 100)))
}

export function scoreLine(pct) {
  return `库内命中度 ${pct}/100（测试）`
}

export function scopeLine() {
  return '只看库里有没有对口资料，与联网调研、回答质量无关。'
}

export function matchScoreNote(c) {
  if (!c || c.mode !== 'vector' || !Number.isFinite(c.top1)) return ''
  const pct = pctOf(c.top1)
  if (pct === null) return ''
  return scoreLine(pct)
}

// 两档动作（用户 2026-11-29 定）：≥80 自己往下做；<80 一律先问用户同不同意继续。
// 60 这条旧线已撤：60–80 不再「给资料、附一句资料不足」，而是先把候选摆给用户看。
export const TIER_ASK = 80 // 相似度 0.66 → p=80：低于此必须先问用户
export function tierNote(c) {
  if (!c || c.mode !== 'vector' || !Number.isFinite(c.top1)) return ''
  const pct = pctOf(c.top1)
  if (pct === null) return ''
  if (pct <= TIER_ASK) {
    return `档位：≤${TIER_ASK}（${pct}/100）——未达直出线。先报分数和可展示的候选（没有就明说）；要继续查库得等用户点头，不查库也可以直接按通用知识或联网作答，但必须标注「库内无匹配（${pct}/100）」「来源」「不确定项」，不要把库外结论说成库内资料。`
  }
  return `档位：>${TIER_ASK}（${pct}/100）——可直接作答，但必须写出引用；有硬错误照样要改。`
}

// 把「检索有多确定」翻成一句人话，交给模型决定要不要硬选。
export function confidenceNote(c) {
  if (!c) return ''
  const s1 = (c.top1 ?? 0).toFixed(3)
  if (c.lowConfidence) {
    return `不太确定：最高相似度只有 ${s1}，这几份都不太像，可能库里没有。先读下面几份确认；确认没有就直说「库里没覆盖」，不要硬答。`
  }
  if (c.close && c.top2 != null) {
    return `前两份得分很接近（${s1} / ${c.top2.toFixed(3)}），两份都读再判断。`
  }
  return ''
}

export function registerExpertTools(ctx, library, hooks = {}) {
  const disposers = []
  for (const definition of createToolDefinitions(library, hooks)) {
    disposers.push(ctx.tools.register(definition))
  }
  return disposers
}

export async function bootLibrary(root) {
  const library = new ExpertLibrary(root)
  await library.ensureRoot()
  return library
}

export { parseFrontmatter }
