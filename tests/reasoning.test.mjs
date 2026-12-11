/**
 * 「模型返回空结果」的归因与自救测试。
 *
 * 真实场景：DeepSeek 适配器的推理档位默认是 `max`，改写请求把整个 maxTokens
 * 花在 reasoning 上，`text-delta` 一个不来 —— 用户看到的就是「空结果」。
 * 这里锁住三件事：能区分截断/只推理/真空；能降到最低推理档；截断后能重试。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'

import { Budget, callText, lowestReasoningEffort } from '../lib/llm.js'
import { rewriteDraft } from '../lib/rewrite.js'
import { OPTIMIZE_ROUTE, registerClientRoutes } from '../lib/client-routes.js'
import { resolveConfig } from '../lib/config.js'

/** 构造一个按剧本产出分片的假 llm。 */
function fakeLlm(script) {
  return {
    requests: [],
    stream(request) {
      this.requests.push(request)
      const { text = '', reasoning = '', finish = 'stop' } = script(this.requests.length, request)
      return (async function* generate() {
        if (reasoning !== '') yield { type: 'reasoning-delta', index: 0, text: reasoning }
        if (text !== '') yield { type: 'text-delta', index: 1, text }
        yield {
          type: 'usage',
          usage: { inputTokens: 5, outputTokens: 9, ...reasoning === '' ? {} : { reasoningTokens: reasoning.length } },
        }
        yield { type: 'finish', reason: { kind: finish } }
      })()
    },
  }
}

const BASE = resolveConfig({ lengthPenalty: 0 })

test('只有推理、没有正文时报 REASONING_ONLY', async () => {
  const llm = fakeLlm(() => ({ reasoning: '让我想想这个问题该怎么改……' }))
  await assert.rejects(
    () => callText({ llm }, { provider: 'p', model: 'm', user: 'x', label: '测试' }),
    error => error.code === 'REASONING_ONLY' && /推理内容/.test(error.message),
  )
})

test('被 max-tokens 截断时报 OUTPUT_TRUNCATED，并带上 maxTokens', async () => {
  const llm = fakeLlm(() => ({ reasoning: '思考中', finish: 'max-tokens' }))
  await assert.rejects(
    () => callText({ llm }, { provider: 'p', model: 'm', user: 'x', maxTokens: 800, label: '测试' }),
    error => error.code === 'OUTPUT_TRUNCATED' && /maxTokens=800/.test(error.message),
  )
})

test('真的什么都没吐时报 EMPTY_RESULT', async () => {
  const llm = fakeLlm(() => ({}))
  await assert.rejects(
    () => callText({ llm }, { provider: 'p', model: 'm', user: 'x', label: '测试' }),
    error => error.code === 'EMPTY_RESULT',
  )
})

test('有正文就正常返回，且不把推理算进正文', async () => {
  const llm = fakeLlm(() => ({ reasoning: '推理一堆', text: '正文' }))
  assert.equal(await callText({ llm }, { provider: 'p', model: 'm', user: 'x' }), '正文')
})

test('reasoningEffort 会透传给适配器', async () => {
  const llm = fakeLlm(() => ({ text: 'ok' }))
  await callText({ llm }, { provider: 'p', model: 'm', user: 'x', reasoningEffort: 'off' })
  assert.equal(llm.requests[0].reasoningEffort, 'off')
})

test('推理 token 计入预算，便于在摘要里说明成本', async () => {
  const llm = fakeLlm(() => ({ reasoning: '想', text: 'ok' }))
  const budget = new Budget(5)
  await callText({ llm }, { provider: 'p', model: 'm', user: 'x', budget })
  assert.equal(budget.reasoningTokens, 1)
})

test('lowestReasoningEffort 取适配器播报的最低档', async () => {
  const llm = {
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off' }, { id: 'max' }] } }),
  }
  assert.equal(await lowestReasoningEffort({ llm }, 'p', 'm'), 'off')
})

test('模型不暴露档位或查询失败时返回 undefined，不阻断调用', async () => {
  assert.equal(await lowestReasoningEffort({ llm: { resolveModelInfo: async () => ({}) } }, 'p', 'm'), undefined)
  assert.equal(await lowestReasoningEffort({ llm: {} }, 'p', 'm'), undefined)
  assert.equal(
    await lowestReasoningEffort({ llm: { resolveModelInfo: async () => { throw new Error('无网络') } } }, 'p', 'm'),
    undefined,
  )
})

test('改写被截断时自动扩预算重试一次', async () => {
  const llm = fakeLlm(call => (call === 1
    ? { reasoning: '先把要求想清楚', finish: 'max-tokens' }
    : { text: '改写后的指令：按前缀输出三条要点。' }))
  llm.resolveModelInfo = async () => ({ reasoning: { efforts: [{ id: 'off' }, { id: 'max' }] } })

  const result = await rewriteDraft({ llm }, {
    text: '帮我看看这段代码',
    rewritePrompt: '改写',
    unlimitedTokens: false,
    provider: 'p',
    model: 'm',
  })

  assert.equal(result.retried, true)
  assert.equal(result.calls, 2)
  assert.equal(llm.requests[0].reasoningEffort, 'off', '两次都应带最低推理档')
  assert.ok(llm.requests[1].maxTokens > llm.requests[0].maxTokens, '第二次预算应更大')
})

test('两次都被截断时明确告诉用户草稿没动', async () => {
  const llm = fakeLlm(() => ({ reasoning: '一直在想', finish: 'max-tokens' }))
  await assert.rejects(
    () => rewriteDraft({ llm }, {
      text: '帮我看看这段代码',
      rewritePrompt: '改写',
      unlimitedTokens: false,
      provider: 'p',
      model: 'm',
    }),
    error => error.code === 'OUTPUT_TRUNCATED' && /草稿未被修改/.test(error.message),
  )
})

test('截断错误在端点上映射为 422', async () => {
  const llm = fakeLlm(() => ({ reasoning: '想', finish: 'max-tokens' }))
  const routes = new Map()
  registerClientRoutes({
    webServer: { register(route) { routes.set(route.path, route.handler); return () => {} } },
  }, { get: name => (name === 'llm' ? llm : undefined) }, {})

  const req = new PassThrough()
  req.method = 'POST'
  req.headers = {}
  const res = {
    statusCode: 0,
    body: '',
    writableEnded: false,
    on() {},
    writeHead(status) { this.statusCode = status },
    end(text) { if (typeof text === 'string') this.body += text; this.writableEnded = true },
  }
  routes.get(OPTIMIZE_ROUTE)(req, res)
  req.end(JSON.stringify({ text: '帮我改一下' }))

  for (let i = 0; i < 200 && !res.writableEnded; i += 1) await new Promise(r => setTimeout(r, 5))
  assert.equal(res.statusCode, 422)
  assert.equal(JSON.parse(res.body).code, 'OUTPUT_TRUNCATED')
})
