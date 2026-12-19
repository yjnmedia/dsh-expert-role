// 资料登记的确定性检查（自包含夹具，不读取真实资料库）：
// references 下每一份「资料」（.md 文件，或带 README.md 的目录）都必须
//   1) 在 manifest.json 的 titles 里（键为 references/<名字>，或指向其内部文件）
//   2) 在 references/index.md 里露过名字
// 反方向也查：manifest 里登记的每条路径都必须真实存在。
// 目的不是让目录好看，而是让「写了资料却检索不到」这件事在测试阶段就炸出来。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ExpertLibrary } from '../lib/library.js'

function makeFixture(t) {
  const base = process.env.H3_STRICT_ARTIFACTS_DIR || os.tmpdir()
  fs.mkdirSync(base, { recursive: true })
  const root = fs.mkdtempSync(path.join(base, 'docs-registration-fixture-h3-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const expertDir = path.join(root, 'fixture-guide')
  const refDir = path.join(expertDir, 'references')
  fs.mkdirSync(path.join(refDir, 'nested'), { recursive: true })
  fs.writeFileSync(path.join(expertDir, 'manifest.json'), JSON.stringify({
    id: 'fixture-guide',
    title: '资料登记隔离夹具',
    titles: {
      'references/guide.md': '指南',
      'references/nested/README.md': '嵌套资料',
    },
  }, null, 2) + '\n')
  fs.writeFileSync(path.join(refDir, 'guide.md'), '# 指南\n\n只存在于隔离夹具的资料。\n')
  fs.writeFileSync(path.join(refDir, 'nested', 'README.md'), '# 嵌套资料\n\n只存在于隔离夹具的目录型资料。\n')
  fs.writeFileSync(path.join(refDir, 'index.md'), '# 索引\n\n- guide.md：指南\n- nested：嵌套资料\n')
  return root
}

function resourcesOf(refDir) {
  const out = []
  for (const entry of fs.readdirSync(refDir, { withFileTypes: true })) {
    if (entry.name === 'index.md' || entry.name === 'queries.md') continue
    if (entry.isFile()) {
      if (entry.name.endsWith('.md')) out.push({ name: entry.name, file: path.join(refDir, entry.name) })
      continue
    }
    const readme = path.join(refDir, entry.name, 'README.md')
    if (fs.existsSync(readme)) out.push({ name: entry.name + '/', file: readme })
  }
  return out
}

async function registrationProblems(root) {
  const lib = new ExpertLibrary(root)
  const ids = await lib.listExpertIds()
  const missingManifest = []
  const missingIndex = []
  const missingFile = []
  let resourcesChecked = 0
  let titlesChecked = 0

  for (const id of ids) {
    const expert = await lib.readExpert(id)
    if (!expert) continue
    const refDir = path.join(lib.expertDir(id), 'references')
    if (!fs.existsSync(refDir)) continue
    const titles = expert.titles || {}
    const indexPath = path.join(refDir, 'index.md')
    const index = fs.existsSync(indexPath) ? fs.readFileSync(indexPath, 'utf8') : ''

    for (const res of resourcesOf(refDir)) {
      resourcesChecked += 1
      const key = 'references/' + res.name.replace(/\/$/, '')
      const covered = Object.keys(titles).some((k) => k === key || k.startsWith(key + '/'))
      if (!covered) missingManifest.push(`${id}/${res.name}`)
      if (!index.includes(res.name.replace(/\/$/, ''))) missingIndex.push(`${id}/${res.name}`)
    }

    // 反方向：登记的路径得真在盘上（允许同一名字换扩展名，如 .json/.md）
    for (const key of Object.keys(titles)) {
      if (!key.startsWith('references/')) continue
      titlesChecked += 1
      const abs = path.join(lib.expertDir(id), key)
      if (fs.existsSync(abs)) continue
      const dir = path.dirname(abs)
      const base = path.basename(abs)
      const alt = fs.existsSync(dir)
        ? fs.readdirSync(dir).some((n) => n === base || n.replace(/\.[^.]+$/, '') === base)
        : false
      if (!alt) missingFile.push(`${id}/${key}`)
    }
  }
  return { ids, missingManifest, missingIndex, missingFile, resourcesChecked, titlesChecked }
}

test('资料都登记了：manifest + index', async (t) => {
  const root = makeFixture(t)
  const result = await registrationProblems(root)
  assert.deepEqual(result.ids, ['fixture-guide'])
  assert.equal(result.resourcesChecked, 2, '文件型和目录型两份资料都应被检查')
  assert.equal(result.titlesChecked, 2, '两条正向登记都应反向核对')
  assert.deepEqual(result.missingManifest, [], `这些资料没进 manifest.titles（检索读不到）：${result.missingManifest.join('、')}`)
  assert.deepEqual(result.missingIndex, [], `这些资料没在 references/index.md 里登记：${result.missingIndex.join('、')}`)
  assert.deepEqual(result.missingFile, [], `这些登记项指向的文件不存在：${result.missingFile.join('、')}`)
})

test('负例：漏登记、漏索引和空指向都能被查出', async (t) => {
  const root = makeFixture(t)
  const manifestPath = path.join(root, 'fixture-guide', 'manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  delete manifest.titles['references/nested/README.md']
  manifest.titles['references/ghost.md'] = '故意指向不存在的文件'
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  fs.writeFileSync(path.join(root, 'fixture-guide', 'references', 'index.md'), '# 空索引\n')

  const result = await registrationProblems(root)
  assert.deepEqual(result.missingManifest, ['fixture-guide/nested/'], '目录型资料漏 manifest 应报出')
  assert.deepEqual(result.missingIndex.sort(), ['fixture-guide/guide.md', 'fixture-guide/nested/'], '未在索引出现的两份资料都应报出')
  assert.deepEqual(result.missingFile, ['fixture-guide/references/ghost.md'], '不存在的登记路径应报出')
})
