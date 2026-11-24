// 回答定稿前的引用自检：只判「能不能机器判」的那一类硬错误。
// 口径（板 §48.13）：①引用了不存在的文件 ②只写文件名且库里找不到 ③引用了候选外但本轮没读的文件（仅提示）
// 结论与原文相反、数值不符这类需要人读，工具不判，只把它们列为「需人工核对」。

const ABS_RE = /[A-Za-z]:[\\/][^\s"'`，。；、）)】\]]+\.(?:md|json|txt|csv|tsv|png|jpg|jpeg|html|yaml|yml)/g
const BARE_RE = /(?:^|[\s（(【[、，,：:])([^\s/\\"'`，。；、）)】\]]+\.(?:md|json|txt|csv|tsv|yaml|yml))/g

/** 从回答正文里抽引用：绝对路径与裸文件名分开。 */
export function extractCitations(text) {
  const body = String(text ?? '')
  const absolute = [...new Set(body.match(ABS_RE) ?? [])]
  const bare = []
  for (const m of body.matchAll(BARE_RE)) {
    const name = m[1]
    if (absolute.some((p) => p.endsWith(name))) continue
    bare.push(name)
  }
  return { absolute, bare: [...new Set(bare)] }
}

/**
 * @param {object} input
 * @param {string} input.answer 草稿正文
 * @param {string[]} [input.citations] 额外声明的引用（绝对路径或文件名）
 * @param {(p: string) => boolean} input.exists 绝对路径是否存在
 * @param {(name: string) => string[]} input.resolveBare 裸文件名 → 库内命中的绝对路径列表
 * @param {string[]} [input.readPaths] 本轮实际读过的路径（用于「候选外补读」提示）
 */
export function checkAnswer({ answer, citations = [], exists, resolveBare, readPaths = [] }) {
  const found = extractCitations(answer)
  const declared = citations.map((c) => String(c).trim()).filter(Boolean)
  const absolute = [...new Set([...found.absolute, ...declared.filter((c) => /[A-Za-z]:[\\/]/.test(c))])]
  const bare = [...new Set([...found.bare, ...declared.filter((c) => !/[A-Za-z]:[\\/]/.test(c) && /\./.test(c))])]

  const hardErrors = []
  const warnings = []

  for (const p of absolute) {
    if (!exists(p)) hardErrors.push(`引用了不存在的文件：${p}`)
  }

  for (const name of bare) {
    if (absolute.some((p) => p.endsWith(name))) continue
    const hits = resolveBare(name)
    if (hits.length === 0) hardErrors.push(`引用只写了文件名，库里找不到：${name}`)
    else if (hits.length > 1) warnings.push(`文件名在库里有多份，建议写全路径：${name}（${hits.length} 份）`)
  }

  if (absolute.length === 0 && bare.length === 0) warnings.push('整段没有写引用，至少写一个资料文件名或路径')

  const readSet = readPaths.map((p) => String(p).replace(/\\/g, '/').toLowerCase())
  // 没传读取记录时无法判断「是否读过」，如实提示，不假装通过。
  if (readSet.length === 0 && absolute.length > 0) {
    warnings.push('未提供本轮读取记录，无法确认引用是否真的读过')
  }
  if (readSet.length > 0) {
    for (const p of absolute) {
      const norm = p.replace(/\\/g, '/').toLowerCase()
      if (!readSet.some((r) => r === norm || r.endsWith('/' + norm.split('/').pop()))) {
        warnings.push(`引用的文件本轮没读过，可能是凭记忆写的：${p}`)
      }
    }
  }

  return {
    ok: hardErrors.length === 0,
    hardErrors,
    warnings,
    counts: { absolute: absolute.length, bare: bare.length },
  }
}

/**
 * 给隔离入口用：用真实库建「裸文件名 → 绝对路径」索引，再跑 checkAnswer。
 * 索引缓存 5 分钟，避免每次请求都扫全库 references。
 */
export function createAnswerChecker(library, { fs, path, ttlMs = 5 * 60_000 } = {}) {
  let cache = { at: 0, index: null }
  const build = () => {
    const index = new Map()
    const walk = (dir) => {
      let entries = []
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        const full = path.join(dir, e.name)
        if (e.isDirectory()) {
          if (e.name === '.cache' || e.name === '.trace' || e.name === 'node_modules') continue
          walk(full)
        } else {
          const key = e.name.toLowerCase()
          if (!index.has(key)) index.set(key, [])
          index.get(key).push(full)
        }
      }
    }
    walk(library.root)
    return index
  }
  return {
    run({ answer, citations = [], readPaths = [] } = {}) {
      const now = Date.now()
      if (!cache.index || now - cache.at > ttlMs) cache = { at: now, index: build() }
      const index = cache.index
      return checkAnswer({
        answer,
        citations: Array.isArray(citations) ? citations : [],
        exists: (p) => {
          try {
            return fs.existsSync(p)
          } catch {
            return false
          }
        },
        resolveBare: (name) => index.get(String(name).toLowerCase()) ?? [],
        readPaths: Array.isArray(readPaths) ? readPaths : [],
      })
    },
    reset() {
      cache = { at: 0, index: null }
    },
  }
}
