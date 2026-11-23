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
