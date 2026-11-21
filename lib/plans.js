import fs from 'node:fs'
import path from 'node:path'

// 面板里那句「打算怎么解决」的真版本：让对应的大类会话回两行，缓存起来复用。
// 插件自己拼的模板只是兜底——模板看着像人话，其实是 if/else。

export const PLAN_FILE = path.join('.trace', 'plans.json')
const MAX_PLANS = 200

export function planKey(expert, query) {
  return String(expert || '') + '\u0000' + String(query || '').trim()
}

export function readPlans(root) {
  try {
    const raw = fs.readFileSync(path.join(root, PLAN_FILE), 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function getPlan(root, expert, query) {
  const all = readPlans(root)
  const hit = all[planKey(expert, query)]
  return hit && (hit.plan || hit.title) ? hit : null
}

export function setPlan(root, expert, query, plan, extra = {}) {
  const all = readPlans(root)
  all[planKey(expert, query)] = {
    plan: String(plan || '').slice(0, 400),
    title: String(extra.title || '').slice(0, 60),
    ts: new Date().toISOString(),
    ...extra,
  }
  const keys = Object.keys(all).sort((a, b) => String(all[b].ts).localeCompare(String(all[a].ts)))
  const trimmed = {}
  keys.slice(0, MAX_PLANS).forEach((key) => { trimmed[key] = all[key] })
  try {
    fs.mkdirSync(path.join(root, '.trace'), { recursive: true })
    fs.writeFileSync(path.join(root, PLAN_FILE), JSON.stringify(trimmed, null, 2), 'utf8')
  } catch {}
  return trimmed[planKey(expert, query)]
}

// 会话回话里挑出标题与方案：允许它带结论/证据，只留这两样。
export function parsePlanReply(text) {
  const value = String(text || '')
  const lines = value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const titleLine = lines.find((line) => /^标题[:：]/.test(line)) || ''
  const planLine = lines.find((line) => /^(方案|打算)[:：]/.test(line)) || ''
  const title = titleLine.replace(/^标题[:：]\s*/, '').replace(/[。；;]$/, '').slice(0, 60)
  let plan = planLine.replace(/^(方案|打算)[:：]\s*/, '').slice(0, 300)
  if (!plan) {
    const pick = lines.filter((line) => !/^标题[:：]/.test(line) && !/^结论[:：]/.test(line) && !/^证据[:：]/.test(line) && !/^待办[:：]/.test(line) && !/^【/.test(line))
    plan = pick.slice(0, 3).join('；').replace(/^(方案|打算)[:：]\s*/, '').slice(0, 300)
  }
  return { title, plan }
}

export function planFromReply(text) {
  const value = String(text || '')
  const lines = value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const pick = lines.filter((line) => !/^结论[:：]/.test(line) && !/^证据[:：]/.test(line) && !/^待办[:：]/.test(line) && !/^【/.test(line))
  const body = pick.slice(0, 3).join('；').replace(/^打算[:：]\s*/, '')
  return body.slice(0, 300)
}
