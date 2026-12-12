/**
 * 客户端 bundle 的装载测试。
 *
 * 不渲染 DOM：只验证三件事 ——
 *   ① 文件能被解析，外壳调用的是 `__ModuleLoader__.load({id, factory})`；
 *   ② factory 返回的插件形状正确（name / inject / apply）；
 *   ③ apply 往 `conversation.composer.dock` 注册了一个 dock 条目。
 * 这三条守住了手写 bundle 最容易写错的地方（id 拼错、忘了 return、槽位名写错）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

/** 极简 React 替身：只满足模块求值期会碰到的成员。 */
const reactStub = {
  createElement: () => null,
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useRef: () => ({ current: undefined }),
  useEffect: () => {},
  useMemo: fn => fn(),
}

/** 装出来的插件定义。 */
let loaded

globalThis.window = {
  __ModuleLoader__: {
    load(definition) {
      loaded = definition
    },
  },
}

await import('../client.js')

test('客户端 bundle 注册到正确的模块 id', () => {
  assert.ok(loaded, '应调用 __ModuleLoader__.load')
  assert.equal(loaded.id, 'dsh-prompt-optimizer', 'id 必须与包名一致，否则宿主对不上 bundle')
  assert.equal(typeof loaded.factory, 'function')
})

test('factory 返回 Cordis 插件形状，并注册 dock 条目', () => {
  const plugin = loaded.factory(name => {
    if (name === 'react' || name === 'react-dom') return reactStub
    throw new Error(`未预期的模块请求：${name}`)
  })

  assert.equal(plugin.name, 'prompt-optimizer')
  assert.deepEqual(plugin.inject, ['slots'])
  assert.equal(typeof plugin.apply, 'function')

  const injected = []
  const registered = []
  const ctx = {
    slots: {
      inject(key, factory) {
        injected.push(key)
        // 真实行为：槽位声明存在时立刻跑一次注册回调。
        factory()
      },
      register(options, component) {
        registered.push({ options, component })
        return () => {}
      },
    },
    effect() {},
  }

  plugin.apply(ctx)

  // 三处 UI：输入框下方一行、左侧栏图标、主区面板。
  assert.deepEqual(injected, ['conversation.composer.dock', 'sidebar.panellist', 'main'])

  const dock = registered.find(item => item.options.name === 'conversation.composer.dock')
  assert.ok(dock, '应注册输入框 dock 条目')
  assert.equal(dock.options.id, 'prompt-optimizer', '用自建 id 才不会顶掉官方统计胶囊')
  assert.equal(dock.options.order, -10)

  const panel = registered.find(item => item.options.name === 'sidebar.panellist')
  assert.ok(panel, '应注册侧栏图标')
  assert.equal(panel.options.id, 'prompt-optimizer')
  assert.equal(panel.options.label, '提示词优化')
  assert.equal(panel.options.order, 100, '排在官方条目之后')

  const page = registered.find(item => item.options.name === 'main')
  assert.ok(page, '应注册主区面板')
  assert.equal(page.options.key, panel.options.id, '侧栏 id 与主区 key 必须一致，否则点了打不开')

  for (const item of registered) assert.equal(typeof item.component, 'function')
})

/** 状态机来自模块导出的测试接缝（浏览器里只被组件使用）。 */
function stateMachine() {
  const plugin = loaded.factory(name => (name === 'react' || name === 'react-dom' ? reactStub : undefined))
  assert.ok(plugin.__state, '应导出 __state 供离线测试驱动')
  return plugin.__state
}

test('状态机：四条转移覆盖 idle / busy / applied', () => {
  const { INITIAL_STATE, reduceComposer } = stateMachine()
  assert.deepEqual(INITIAL_STATE, { status: 'idle', stash: null })

  const failedFirst = reduceComposer(reduceComposer(INITIAL_STATE, { type: 'start' }), { type: 'failure' })
  assert.equal(failedFirst.status, 'idle', '首次失败退回 idle，草稿不动')

  const applied = reduceComposer(reduceComposer(INITIAL_STATE, { type: 'start' }), {
    type: 'success',
    original: '原文',
    text: '改写后',
  })
  assert.deepEqual(applied, { status: 'applied', stash: { original: '原文', applied: '改写后' } })

  const failedAgain = reduceComposer(reduceComposer(applied, { type: 'start' }), { type: 'failure' })
  assert.deepEqual(failedAgain, applied, '二次优化失败应保留原有恢复点')

  assert.deepEqual(reduceComposer(applied, { type: 'restore' }), INITIAL_STATE)
  assert.deepEqual(reduceComposer(applied, { type: 'sent' }), INITIAL_STATE)
})

test('状态机：二次优化不覆盖最初的恢复点', () => {
  const { reduceComposer, originalFor } = stateMachine()
  const first = reduceComposer(INITIAL_STATE_START(), { type: 'success', original: '最初的草稿', text: '第一版' })
  const second = reduceComposer(first, { type: 'start' })

  // 组件在 start 之后用 originalFor 决定本次写回什么，规则就在这里。
  assert.equal(originalFor(second, '用户又改过的草稿'), '最初的草稿')
  assert.equal(originalFor(INITIAL_STATE_START(), '用户当前草稿'), '用户当前草稿', '没有恢复点时取当前草稿')

  const afterSecond = reduceComposer(second, { type: 'success', original: originalFor(second, 'x'), text: '第二版' })
  assert.equal(afterSecond.stash.original, '最初的草稿')
  assert.equal(afterSecond.stash.applied, '第二版')
})

test('状态机：优化后手改草稿才算需要二次确认', () => {
  const { reduceComposer, needsConfirm } = stateMachine()
  const applied = reduceComposer(INITIAL_STATE_START(), { type: 'success', original: '原文', text: '改写后' })

  assert.equal(needsConfirm(applied, '改写后'), false, '内容没变不需要确认')
  assert.equal(needsConfirm(applied, '改写后\n'), false, '仅首尾空白差异不算修改')
  assert.equal(needsConfirm(applied, '改写后我又加了一句'), true)
  assert.equal(needsConfirm({ status: 'idle', stash: null }, '随便'), false)
})

test('状态机：会话切换按各自恢复点恢复', () => {
  const { reduceComposer, INITIAL_STATE } = stateMachine()
  const withStash = reduceComposer(INITIAL_STATE, { type: 'session', stash: { original: 'A', applied: 'A2' } })
  assert.equal(withStash.status, 'applied')
  assert.deepEqual(reduceComposer(withStash, { type: 'session', stash: undefined }), INITIAL_STATE)
})

/** `start` 之后的空闲态，供上一条用例从「无恢复点」起手。 */
function INITIAL_STATE_START() {
  const { INITIAL_STATE, reduceComposer } = stateMachine()
  return reduceComposer(INITIAL_STATE, { type: 'start' })
}

test('能力清单决定渲染哪些开关：旧宿主不出现「无限 token」', () => {
  const { visibleToggles, supports } = stateMachine()

  const current = { features: ['rewritePrompt', 'unlimitedTokens', 'generationQualityMode'] }
  assert.deepEqual(visibleToggles(current), { rewriteSize: true, unlimitedToken: true })

  // 上一版宿主：只支持 unlimitedTokens，没有 generationQualityMode。
  const older = { features: ['rewritePrompt', 'unlimitedTokens'] }
  assert.deepEqual(visibleToggles(older), { rewriteSize: true, unlimitedToken: false })

  // 更老的宿主根本不播报 features：按它确实支持的键走。
  const legacy = { rewritePrompt: 'x', unlimitedTokens: false }
  assert.equal(supports(legacy, 'unlimitedTokens'), true)
  assert.equal(supports(legacy, 'generationQualityMode'), false)

  // 设置还没读回来：一个都不渲染，避免闪一下再消失。
  assert.deepEqual(visibleToggles(null), { rewriteSize: false, unlimitedToken: false })
})
