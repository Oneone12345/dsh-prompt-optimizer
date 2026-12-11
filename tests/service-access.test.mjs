/**
 * 服务读取与崩溃隔离的回归测试。
 *
 * 背景：真实故障是 `ctx.llm` 直接访问触发 Cordis 的 inject 检查
 * （`cannot get property "llm" without inject`），异常穿过 http 监听器把宿主
 * 进程以 exit 1 结束。这里锁住两件事：一律走 `ctx.get()`；handler 抛错只能
 * 变成一次 500。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'

import { OPTIMIZE_ROUTE, guard, registerClientRoutes } from '../lib/client-routes.js'
import { callText } from '../lib/llm.js'

/** 假请求。 */
function fakeRequest({ method = 'GET', body } = {}) {
  const req = new PassThrough()
  req.method = method
  req.headers = {}
  req.end(body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)))
  return req
}

/** 假响应。 */
function fakeResponse() {
  return {
    statusCode: 0,
    body: '',
    writableEnded: false,
    on() {},
    writeHead(status) { this.statusCode = status },
    end(text) { if (typeof text === 'string') this.body += text; this.writableEnded = true },
    json() { return JSON.parse(this.body) },
  }
}

/** 等到响应写完。 */
async function settled(res) {
  for (let i = 0; i < 200 && !res.writableEnded; i += 1) await new Promise(resolve => setTimeout(resolve, 5))
  return res
}

/** 假子上下文：捕获路由。 */
function fakeChild() {
  const routes = new Map()
  return {
    routes,
    webServer: { register({ path: route, handler }) { routes.set(route, handler); return () => routes.delete(route) } },
  }
}

test('无 llm 服务的上下文返回 503，而不是抛 inject 错误', async () => {
  // 真实的 Cordis 上下文没有 llm 时，`ctx.get('llm')` 返回 undefined；
  // 直接 `ctx.llm` 会抛 "cannot get property … without inject"。
  const cordisLike = { get: () => undefined }
  const child = fakeChild()
  registerClientRoutes(child, cordisLike, {})

  const res = fakeResponse()
  child.routes.get(OPTIMIZE_ROUTE)(fakeRequest({ method: 'POST', body: { text: '改一下' } }), res)
  await settled(res)

  assert.equal(res.statusCode, 503)
  assert.equal(res.json().code, 'NO_LLM')
})

test('同步抛错的 handler 被转换成 500，不外泄异常', async () => {
  const res = fakeResponse()
  guard(() => { throw new Error('handler 内部炸了') })(fakeRequest(), res)
  await settled(res)
  assert.equal(res.statusCode, 500)
  assert.equal(res.json().code, 'HANDLER_CRASH')
  assert.match(res.json().error, /handler 内部炸了/)
})

test('异步拒绝的 handler 同样被兜住', async () => {
  const res = fakeResponse()
  guard(async () => { throw new Error('异步失败') })(fakeRequest(), res)
  await settled(res)
  assert.equal(res.statusCode, 500)
  assert.equal(res.json().code, 'HANDLER_CRASH')
})

test('响应已经写出时不再二次写', async () => {
  const res = fakeResponse()
  guard(async () => {
    res.writeHead(200)
    res.end('{"ok":true}')
    throw new Error('写完才炸')
  })(fakeRequest(), res)
  await settled(res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().ok, true)
})

test('callText 在服务缺失时给出可读错误，而不是 inject 异常', async () => {
  await assert.rejects(
    () => callText({ get: () => undefined }, {
      provider: 'p', model: 'm', user: 'hi', label: '测试调用',
    }),
    /llm 服务未挂载/,
  )
})

test('模拟 Cordis 语义：ctx.llm 抛错、ctx.get(llm) 可用时改写仍能成功', async () => {
  // 这是对真实故障最贴近的复现：属性访问抛 inject 错误，只有 get() 能读到服务。
  const llm = {
    stream() {
      return (async function* generate() {
        yield { type: 'text-delta', index: 0, text: '改写后的指令' }
        yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 4 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const ctx = {
    get: name => (name === 'llm' ? llm : undefined),
    tools: { register: () => () => {} },
    inject() {},
    effect() {},
  }
  Object.defineProperty(ctx, 'llm', {
    get() {
      throw new Error('cannot get property "llm" without inject')
    },
  })

  const child = fakeChild()
  registerClientRoutes(child, ctx, { lengthPenalty: 0 })

  const res = fakeResponse()
  child.routes.get(OPTIMIZE_ROUTE)(fakeRequest({ method: 'POST', body: { text: '帮我看看这段代码' } }), res)
  await settled(res)

  assert.equal(res.statusCode, 200, `实际响应：${res.body}`)
  assert.equal(res.json().text, '改写后的指令')
})
