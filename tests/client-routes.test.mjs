/**
 * 宿主端点的离线测试：设置读写 + 改写的成功/失败路径。
 *
 * 用假的 `webServer` 捕获 handler、假的 req/res 走一遍真实的请求生命周期，
 * 不需要起 HTTP 服务，也不需要 DSH 进程。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'

import {
  OPTIMIZE_ROUTE,
  SETTINGS_ROUTE,
  applySettingsPatch,
  registerClientRoutes,
  settingsPayload,
} from '../lib/client-routes.js'
import { composeRewriteSystem, outputBudget } from '../lib/rewrite.js'
import { DEFAULT_REWRITE_PROMPT } from '../lib/config.js'

// 每个测试文件用独立的 DSH_HOME，避免写到真实的 ~/.dsh。
const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-po-routes-'))
process.env.DSH_HOME = home

/** 假请求：一个带 method/headers 的可读流。 */
function fakeRequest({ method = 'GET', body } = {}) {
  const req = new PassThrough()
  req.method = method
  req.headers = {}
  if (body !== undefined) req.end(typeof body === 'string' ? body : JSON.stringify(body))
  else req.end()
  return req
}

/** 假响应：记下状态码与响应体。 */
function fakeResponse() {
  return {
    statusCode: 0,
    headers: undefined,
    body: '',
    writableEnded: false,
    on() {},
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = headers
    },
    end(text) {
      if (typeof text === 'string') this.body += text
      this.writableEnded = true
    },
    json() {
      return JSON.parse(this.body)
    },
  }
}

/** 假子上下文：捕获注册的路由。 */
function fakeChild() {
  const routes = new Map()
  return {
    routes,
    webServer: {
      register({ path: route, handler }) {
        routes.set(route, handler)
        return () => routes.delete(route)
      },
    },
  }
}

/** 假 llm：固定回复。 */
function fakeCtx(reply = '改写后的指令：请输出三条要点。') {
  return {
    llm: {
      stream() {
        return (async function* generate() {
          yield { type: 'text-delta', index: 0, text: reply }
          yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 5 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
  }
}

/** 等到响应写完。 */
async function settled(res) {
  for (let i = 0; i < 200 && !res.writableEnded; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  return res
}

/** 起一个带路由的实例。 */
function boot(ctx = fakeCtx(), rowConfig = {}) {
  const child = fakeChild()
  registerClientRoutes(child, ctx, rowConfig)
  return child
}

test('GET /settings 返回改写指令、开关与默认值', async () => {
  const child = boot()
  const res = fakeResponse()
  child.routes.get(SETTINGS_ROUTE)(fakeRequest(), res)
  await settled(res)
  const body = res.json()
  assert.equal(res.statusCode, 200)
  assert.equal(body.rewritePrompt, DEFAULT_REWRITE_PROMPT)
  assert.equal(body.unlimitedTokens, false)
  assert.equal(body.defaults.rewritePrompt, DEFAULT_REWRITE_PROMPT)
  assert.equal(body.limits.draft, 20000)
})

test('PUT /settings 落盘，并且不影响文件里的其他键', async () => {
  await fs.writeFile(
    path.join(home, 'prompt-optimizer.json'),
    JSON.stringify({ provider: 'deepseek-account', rounds: 5 }),
    'utf8',
  )
  const child = boot()

  const put = fakeResponse()
  child.routes.get(SETTINGS_ROUTE)(fakeRequest({
    method: 'PUT',
    body: { rewritePrompt: '  只输出英文。  ', unlimitedTokens: true },
  }), put)
  await settled(put)
  assert.equal(put.statusCode, 200)
  assert.equal(put.json().rewritePrompt, '只输出英文。')
  assert.equal(put.json().unlimitedTokens, true)

  const raw = JSON.parse(await fs.readFile(path.join(home, 'prompt-optimizer.json'), 'utf8'))
  assert.equal(raw.provider, 'deepseek-account', '手写的 provider 不能被界面保存抹掉')
  assert.equal(raw.rounds, 5)
  assert.equal(raw.rewritePrompt, '只输出英文。')
  assert.equal(raw.unlimitedTokens, true)

  const get = fakeResponse()
  child.routes.get(SETTINGS_ROUTE)(fakeRequest(), get)
  await settled(get)
  assert.equal(get.json().rewritePrompt, '只输出英文。')
})

test('PUT /settings 拒绝空指令与非法类型', async () => {
  const child = boot()
  // 上一条用例已经写进同一个 DSH_HOME；这里只验证「校验失败不改坏已存值」。
  const before = settingsPayload({}).rewritePrompt
  for (const body of [
    { rewritePrompt: '   ' },
    { rewritePrompt: 42 },
    { unlimitedTokens: 'yes' },
    {},
  ]) {
    const res = fakeResponse()
    child.routes.get(SETTINGS_ROUTE)(fakeRequest({ method: 'PUT', body }), res)
    await settled(res)
    assert.equal(res.statusCode, 400, `应拒绝 ${JSON.stringify(body)}`)
    assert.equal(res.json().code, 'INVALID_SETTINGS')
  }
  assert.equal(settingsPayload({}).rewritePrompt, before, '校验失败不能把已存的设置改坏')
})

test('POST /optimize 成功时返回改写文本与耗时', async () => {
  const child = boot()
  const res = fakeResponse()
  child.routes.get(OPTIMIZE_ROUTE)(fakeRequest({ method: 'POST', body: { text: '帮我看看这段代码' } }), res)
  await settled(res)
  const body = res.json()
  assert.equal(res.statusCode, 200)
  assert.equal(body.ok, true)
  assert.equal(body.text, '改写后的指令：请输出三条要点。')
  assert.equal(body.sourceChars, 8)
  assert.ok(body.ms >= 0)
  assert.ok(body.maxTokens >= 300)
})

test('POST /optimize 空草稿返回 400', async () => {
  const child = boot()
  const res = fakeResponse()
  child.routes.get(OPTIMIZE_ROUTE)(fakeRequest({ method: 'POST', body: { text: '   ' } }), res)
  await settled(res)
  assert.equal(res.statusCode, 400)
  assert.equal(res.json().code, 'EMPTY_TEXT')
})

test('POST /optimize 未挂 llm 时返回 503', async () => {
  const child = boot({})
  const res = fakeResponse()
  child.routes.get(OPTIMIZE_ROUTE)(fakeRequest({ method: 'POST', body: { text: '随便写点' } }), res)
  await settled(res)
  assert.equal(res.statusCode, 503)
  assert.equal(res.json().code, 'NO_LLM')
})

test('POST /optimize 模型报错时 502，且不回写文本', async () => {
  const broken = {
    llm: {
      stream() {
        return (async function* generate() {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'api key 无效' } } }
        })()
      },
    },
  }
  const child = boot(broken)
  const res = fakeResponse()
  child.routes.get(OPTIMIZE_ROUTE)(fakeRequest({ method: 'POST', body: { text: '改一下' } }), res)
  await settled(res)
  assert.equal(res.statusCode, 502)
  assert.equal(res.json().ok, false)
  assert.match(res.json().error, /api key 无效/)
  assert.equal(res.json().text, undefined)
})

test('质量优先模式同时改指令与输出预算', () => {
  const compact = composeRewriteSystem('指令', false)
  const quality = composeRewriteSystem('指令', true)
  assert.ok(compact.includes('1.6 倍'))
  assert.ok(quality.includes('不计 token'))
  assert.notEqual(compact, quality)

  assert.equal(outputBudget(100, false), 800, '短草稿也留够写约束的空间')
  assert.equal(outputBudget(2000, false), 4096, '长草稿按 2 倍算')
  assert.equal(outputBudget(10, false), 800)
  assert.equal(outputBudget(100000, false), 4096, '长草稿不放开到失控')
  assert.equal(outputBudget(100000, true), 8192)
})

test('请求体过大与非法 JSON 都有明确错误码', async () => {
  const child = boot()
  const huge = fakeResponse()
  child.routes.get(OPTIMIZE_ROUTE)(fakeRequest({ method: 'POST', body: `{"text":"${'a'.repeat(1024 * 1024)}"}` }), huge)
  await settled(huge)
  assert.equal(huge.statusCode, 413)

  const bad = fakeResponse()
  child.routes.get(SETTINGS_ROUTE)(fakeRequest({ method: 'PUT', body: '{not json' }), bad)
  await settled(bad)
  assert.equal(bad.statusCode, 400)
  assert.equal(bad.json().code, 'INVALID_JSON')
})

test('applySettingsPatch 只接受白名单字段', () => {
  const snapshot = applySettingsPatch({ rewritePrompt: '写短一点', provider: 'evil/route' }, {})
  assert.equal(snapshot.rewritePrompt, '写短一点')
  assert.equal(snapshot.limits.draft, 20000)
})
