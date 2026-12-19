import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CREATE_CONSENT_TTL_MS,
  createConsentOf,
  explicitCreateIntent,
  noteCreateOffer,
  noteUserMessage,
  resetCreateGate,
  takeCreateDecision,
} from '../lib/create-gate.js'

const agree = async (text) => (/(可以|行|建吧|^2$|选\s*B|就用这个|同意)/.test(text) ? 'agree' : 'other')
const deny = async (text) => (/不要|别建|算了/.test(text) ? 'deny' : 'other')

test.beforeEach(() => resetCreateGate())

test('用户选了编号，语义判成同意就放行', async () => {
  noteCreateOffer('s1', 3)
  await new Promise((resolve) => setTimeout(resolve, 3))
  noteUserMessage('s1', '2')
  assert.equal(await takeCreateDecision('s1', agree), 'agree')
  assert.ok(createConsentOf('s1'))
})

test('用户回「可以」也算，不必复述「新建专家」', async () => {
  noteCreateOffer('s1', 3)
  await new Promise((resolve) => setTimeout(resolve, 3))
  noteUserMessage('s1', '可以')
  assert.equal(await takeCreateDecision('s1', agree), 'agree')
})

test('用户在提问，不算同意', async () => {
  noteCreateOffer('s1', 3)
  await new Promise((resolve) => setTimeout(resolve, 3))
  noteUserMessage('s1', '为什么是 2？')
  assert.equal(await takeCreateDecision('s1', agree), 'none')
  assert.equal(createConsentOf('s1'), undefined)
})

test('用户说不建，直接拒绝并清掉这条建议', async () => {
  noteCreateOffer('s1', 3)
  await new Promise((resolve) => setTimeout(resolve, 3))
  noteUserMessage('s1', '算了，不要建')
  assert.equal(await takeCreateDecision('s1', deny), 'deny')
  assert.equal(createConsentOf('s1'), undefined)
})

test('没给过建议时，用户说什么都不算同意', async () => {
  noteUserMessage('s1', '可以')
  assert.equal(await takeCreateDecision('s1', agree), 'none')
})

test('建议之前的旧话不算（只看建议之后说的）', async () => {
  noteUserMessage('s1', '可以')
  noteCreateOffer('s1', 3)
  await new Promise((resolve) => setTimeout(resolve, 3))
  noteUserMessage('s1', '这个资料讲的是官网')
  assert.equal(await takeCreateDecision('s1', agree), 'none')
})

test('判不了（judge 抛错或没给结论）时按没同意处理', async () => {
  noteCreateOffer('s1', 3)
  await new Promise((resolve) => setTimeout(resolve, 3))
  noteUserMessage('s1', '可以')
  assert.equal(await takeCreateDecision('s1', async () => undefined), 'none')
  assert.equal(await takeCreateDecision('s1', async () => { throw new Error('模型挂了') }), 'none')
})

test('授权只对当前会话有效，且会过期', async () => {
  noteCreateOffer('s1', 3)
  await new Promise((resolve) => setTimeout(resolve, 3))
  noteUserMessage('s1', '可以')
  await takeCreateDecision('s1', agree)
  assert.ok(createConsentOf('s1'))
  assert.equal(createConsentOf('s2'), undefined)
  createConsentOf('s1').at -= CREATE_CONSENT_TTL_MS + 1
  assert.equal(createConsentOf('s1'), undefined)
})

test('用户原话点名「新建…专家」算授权，否定词仍拦', () => {
  assert.equal(explicitCreateIntent('新建 web-stack-recon'), true)
  assert.equal(explicitCreateIntent('建一个技能控制专家'), true)
  assert.equal(explicitCreateIntent('先别建专家'), false)
  assert.equal(explicitCreateIntent('别新建专家'), false)
})
