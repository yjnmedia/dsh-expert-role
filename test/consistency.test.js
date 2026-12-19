// 一致性检查（自包含夹具；只在测试自己创建的临时资料库上运行）：
//   1) 两级目录里，专家目录名必须等于 manifest.id；
//   2) SKILL.md 写死的「N 位专家 / M 个文件」必须和磁盘一致（数字是快照）；
//   3) SKILL.md 点到的 references/... 路径必须真实存在；
//   4) taxonomy 的八类必须与预先独立的八类期望及磁盘顶层目录一一对应；
//   5) 会话回话的【要你看·…】标记：合法标记认得对，乱写的标记不崩、照样算「要你看」。
// 真库验收另见 consistency-real-library.acceptance.mjs：必须由人显式指定资料库，本轮未运行。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ExpertLibrary } from '../lib/library.js'
import { judgeNeeds, judgeFields } from '../lib/session-log.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.join(here, '..')

// 独立期望：不从 taxonomy.json 或被测实现反推，且夹具不是空库。
const EXPECTED_CATEGORIES = Object.freeze([
  '平台与运行', '工程与交付', '界面与体验', '内容生产',
  '人工智能', '终端与场景', '业务与运营', '专业技术',
])

function makeFixture(t) {
  const base = process.env.H3_STRICT_ARTIFACTS_DIR || os.tmpdir()
  fs.mkdirSync(base, { recursive: true })
  const root = fs.mkdtempSync(path.join(base, 'consistency-fixture-h3-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  // 按实际分类放三位专家：一个总入口、两个叶子；类别编号随后由期望顺序生成。
  const dirs = EXPECTED_CATEGORIES.map((title, index) => `${String(index + 1).padStart(2, '0')}-${title}`)
  for (const dir of dirs) fs.mkdirSync(path.join(root, dir), { recursive: true })

  const routerDir = path.join(root, 'expert-library')
  fs.mkdirSync(path.join(routerDir, 'references'), { recursive: true })
  fs.writeFileSync(path.join(routerDir, 'manifest.json'), JSON.stringify({ id: 'expert-library', title: '测试总入口' }, null, 2) + '\n')
  fs.writeFileSync(path.join(routerDir, 'SKILL.md'), '# 测试总入口\n\n本库共有 2 位专家。\n\n路由说明见 references/router.md。\n')
  fs.writeFileSync(path.join(routerDir, 'references', 'router.md'), '# 路由说明\n\n这是隔离夹具的路由文件。\n')

  const leaves = [
    { category: dirs[0], dir: 'platform-fixture', title: '平台与运行夹具' },
    { category: dirs[2], dir: 'ui-fixture', title: '界面与体验夹具' },
  ]
  for (const leaf of leaves) {
    const expertDir = path.join(root, leaf.category, leaf.dir)
    fs.mkdirSync(path.join(expertDir, 'references'), { recursive: true })
    fs.writeFileSync(path.join(expertDir, 'manifest.json'), JSON.stringify({ id: leaf.dir, title: leaf.title }, null, 2) + '\n')
    fs.writeFileSync(path.join(expertDir, 'SKILL.md'), `# ${leaf.title}\n\n仅 1 位专家。\n\n参考资料：references/guide.md。\n`)
    fs.writeFileSync(path.join(expertDir, 'references', 'guide.md'), `# ${leaf.title}资料\n\n这是真实存在于隔离夹具的文档。\n`)
  }
  return root
}

async function openLib(root) {
  const lib = new ExpertLibrary(root)
  const ids = await lib.listExpertIds()
  return { lib, ids }
}

async function idFailures(root) {
  const { lib, ids } = await openLib(root)
  const bad = []
  for (const id of ids) {
    // readExpert 返回对象的 id 取的是目录名，会掩盖磁盘上的 manifest.id；本项核对原始 manifest 字段。
    const manifestPath = path.join(lib.expertDir(id), 'manifest.json')
    let manifest
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) }
    catch { bad.push(id + '：读不到 manifest.json'); continue }
    if (Object.hasOwn(manifest, 'id') && manifest.id !== id) bad.push(id + '：manifest.id=' + manifest.id)
  }
  return { ids, bad }
}

async function skillFailures(root) {
  const { lib, ids } = await openLib(root)
  const totalExperts = ids.length
  const bad = []
  let expertsChecked = 0
  let claimsChecked = 0
  for (const id of ids) {
    const file = path.join(lib.expertDir(id), 'SKILL.md')
    if (!fs.existsSync(file)) { bad.push(id + '：没有 SKILL.md'); continue }
    expertsChecked += 1
    const text = fs.readFileSync(file, 'utf8')
    for (const m of text.matchAll(/(\d+)\s*位专家/g)) {
      claimsChecked += 1
      const claimed = Number(m[1])
      const expected = id === 'expert-library' ? totalExperts - 1 : 1
      if (claimed !== expected) bad.push(`${id}：写「${claimed} 位专家」，实际 ${expected}`)
    }
    if (id === 'expert-library' && /\d+\s*(?:份资料|个文件)/.test(text)) {
      bad.push(`${id}：SKILL.md 写死了文件数，改成「用 expert_status 查」`)
    }
  }
  return { ids, bad, expertsChecked, claimsChecked }
}

async function referenceFailures(root) {
  const { lib, ids } = await openLib(root)
  const missing = []
  let referencesChecked = 0
  for (const id of ids) {
    const file = path.join(lib.expertDir(id), 'SKILL.md')
    if (!fs.existsSync(file)) continue
    const dir = lib.expertDir(id)
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/(?:references|references\/)[^\s`'")）\]]+\.(?:md|json)/g)) {
      referencesChecked += 1
      const rel = m[0].replace(/^\/+/, '')
      if (!fs.existsSync(path.join(dir, rel))) missing.push(id + '：' + rel)
    }
  }
  return { missing: [...new Set(missing)], referencesChecked }
}

function taxonomyState(root) {
  const taxo = JSON.parse(fs.readFileSync(path.join(repo, 'taxonomy.json'), 'utf8'))
  const titles = (taxo.categories || taxo.groups || []).map((c) => c.title || c.name).filter(Boolean)
  const dirs = fs.readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^\d{2}-/.test(e.name))
    .map((e) => e.name.replace(/^\d{2}-/, ''))
  return { titles, dirs }
}

test('专家目录名 == manifest.id', async (t) => {
  const root = makeFixture(t)
  const { ids, bad } = await idFailures(root)
  assert.deepEqual(ids, ['expert-library', 'platform-fixture', 'ui-fixture'], '夹具须实际读到三位专家')
  assert.deepEqual(bad, [])
})

test('SKILL.md 写死的数字与磁盘一致', async (t) => {
  const root = makeFixture(t)
  const { bad, expertsChecked, claimsChecked } = await skillFailures(root)
  assert.equal(expertsChecked, 3, '三份 SKILL.md 都应被检查')
  assert.equal(claimsChecked, 3, '总入口与两个叶子各有一条专家数声明')
  assert.deepEqual(bad, [])
})

test('SKILL.md 点到的 references 路径真实存在', async (t) => {
  const root = makeFixture(t)
  const { missing, referencesChecked } = await referenceFailures(root)
  assert.equal(referencesChecked, 3, '路由与两个叶子的三条引用都应被检查')
  assert.deepEqual(missing, [])
})

test('预定义八类、taxonomy 与磁盘大类目录一一对应', (t) => {
  const root = makeFixture(t)
  const { titles, dirs } = taxonomyState(root)
  assert.equal(EXPECTED_CATEGORIES.length, 8)
  assert.deepEqual(titles, EXPECTED_CATEGORIES, '产品 taxonomy 的八类须与独立预定义顺序一致')
  assert.deepEqual(dirs.sort(), EXPECTED_CATEGORIES.slice().sort(), '磁盘须有与期望一致的非空八类夹具')
})

test('会话标记：合法的认得对，乱写的不崩且照样算要你看', () => {
  assert.equal(judgeNeeds('这轮没事。【不用你看】').need, false)
  assert.deepEqual(
    (() => { const j = judgeFields(judgeNeeds('补两份资料要花钱。【要你看·花额度】')); return { need: j.need, kind: j.needKind } })(),
    { need: true, kind: 'spend' },
  )
  const weird = judgeFields(judgeNeeds('【要你看·这个我瞎写的】随你怎么说'))
  assert.equal(weird.need, true, '乱写的标记也要算「要你看」，不能当成没事')
  assert.ok(weird.needKind, '乱写的标记也要给个归类，不能是空')
})

test('负例：错 id、错人数、坏引用、少类别都能被查出', async (t) => {
  const root = makeFixture(t)
  const uiDir = path.join(root, '03-界面与体验', 'ui-fixture')
  fs.writeFileSync(path.join(uiDir, 'manifest.json'), JSON.stringify({ id: 'wrong-id' }) + '\n')
  fs.writeFileSync(path.join(uiDir, 'SKILL.md'), '# 故意写错\n\n共有 9 位专家。\n\n引用 references/guide.md 和 references/absent.md。\n')
  fs.rmSync(path.join(root, '08-专业技术'), { recursive: true })

  const ids = await idFailures(root)
  assert.deepEqual(ids.bad, ['ui-fixture：manifest.id=wrong-id'])
  const skills = await skillFailures(root)
  assert.ok(skills.bad.some((item) => item.includes('写「9 位专家」，实际 1')), '错人数应报出')
  const refs = await referenceFailures(root)
  assert.deepEqual(refs.missing, ['ui-fixture：references/absent.md'], '缺失引用应报出，已有引用不误报')
  assert.deepEqual(taxonomyState(root).dirs, EXPECTED_CATEGORIES.slice(0, 7), '少一大类须与独立八类期望不同')
})
