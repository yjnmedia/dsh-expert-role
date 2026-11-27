// 离线客户端冒烟：模拟 __ModuleLoader__，确认 client bundle 能导出 name/inject/apply，
// 且 apply() 只调用 slots 上存在的接口（左栏行 sidebar.panellist + 主区页 main）。
// 运行：node scripts/client-smoke.mjs
import assert from 'node:assert/strict'

let definition
globalThis.window = {
  __ModuleLoader__: {
    load(def) {
      definition = def
    },
  },
}

await import('../lib/client.js')
assert.ok(definition, '应调用 window.__ModuleLoader__.load')
assert.equal(definition.id, 'dsh-expert-role')
assert.equal(typeof definition.factory, 'function')

const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
  Fragment: {},
  useState: (value) => [value, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
}

const exportsObj = definition.factory((name) => {
  assert.equal(name, 'react', `未知的 require：${name}`)
  return React
})

assert.equal(exportsObj.name, 'dsh-expert-role')
assert.deepEqual(exportsObj.inject, ['slots'])
assert.equal(typeof exportsObj.apply, 'function')

const seen = []
const ctx = {
  effect(fn) {
    const dispose = fn()
    return typeof dispose === 'function' ? dispose : () => {}
  },
  slots: {
    inject(name, factory) {
      assert.ok(
        name === 'sidebar.panellist' || name === 'main' || name === 'conversation.chat.reasoning.body',
        `未声明的插槽：${name}`,
      )
      return factory()
    },
    register(spec, component) {
      assert.equal(typeof component, 'function')
      seen.push({ ...spec, component })
      return () => {}
    },
  },
}

exportsObj.apply(ctx)

const row = seen.find((spec) => spec.name === 'sidebar.panellist')
const page = seen.find((spec) => spec.name === 'main')
assert.ok(row, '应注册左栏一行')
assert.equal(row.id, 'expert-library')
assert.equal(typeof row.label, 'function')
assert.equal(typeof row.label(), 'string')
assert.equal(typeof row.order, 'number')
assert.ok(page, '应注册主区一页')
assert.equal(page.key, 'expert-library')
const cot = seen.find((spec) => spec.name === 'conversation.chat.reasoning.body')
assert.ok(cot, '应注册思考块译文')
assert.equal(seen.length, 3, '只应注册这三处')

// body 是替换式单槽：关掉开关时也必须把正文交回官方 content Factory，
// 之前在这里 return null，直接把整块思考抹成空白。
function factoryNodes(node, found = []) {
  if (!node || typeof node !== 'object') return found
  if (node.factory) found.push(node)
  for (const child of node.children || []) factoryNodes(child, found)
  return found
}

const tree = cot.component({
  text: '原始思考正文',
  running: false,
  renderFactorySlot: (name, props) => ({ factory: name, text: props.text }),
})
const nodes = factoryNodes(tree)
assert.ok(nodes.length >= 1, '关闭开关时也不许把正文抹掉')
assert.equal(nodes[0].factory, 'conversation.chat.reasoning.content', '正文必须走官方 content Factory')
assert.equal(nodes[0].text, '原始思考正文', '关闭时应原样显示原文')

console.log(JSON.stringify({ ok: true, row: row.id, page: page.key, cot: cot.name }, null, 2))

// 老版本宿主的 slot 表里没有思考块这一项：向未声明的 slot 注册会抛错。
// 这种情况只该让翻译功能失效，不能连累专家库其余界面（插件激活失败会整包不可用）。
const fallbackSeen = []
const oldHostCtx = {
  effect(fn) {
    const dispose = fn()
    return typeof dispose === 'function' ? dispose : () => {}
  },
  slots: {
    inject(name, factory) {
      if (name === 'conversation.chat.reasoning.body') throw new Error('unknown slot')
      return factory()
    },
    register(spec) {
      fallbackSeen.push(spec)
      return () => {}
    },
  },
}
assert.doesNotThrow(() => exportsObj.apply(oldHostCtx), '老宿主缺思考块插槽时也不能整包失败')
assert.equal(fallbackSeen.length, 2, '左栏行与主区页仍应注册')
assert.ok(fallbackSeen.some((spec) => spec.name === 'sidebar.panellist'))
assert.ok(fallbackSeen.some((spec) => spec.name === 'main'))
