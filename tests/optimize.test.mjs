/**
 * 离线测试：用假的 llm 服务跑通整条链路，不需要网络与 DSH 进程。
 *
 * 覆盖：迭代闭环能否把「缺一条约束」的提示词改对、产物是否落盘、报告是否
 * 含可复核的结论、以及 diff/判定解析这两个纯函数。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { optimizePrompt } from '../lib/optimize.js'
import { resolveConfig } from '../lib/config.js'
import { Budget } from '../lib/llm.js'
import { parseJudge } from '../lib/bench.js'
import { unifiedDiff, lineDiff, writeArtifacts } from '../lib/render.js'
import { apply } from '../index.js'

/** 造一个够用的假上下文：llm.stream 按 system 内容决定输出。 */
function fakeCtx({ onCall } = {}) {
  const registered = []
  return {
    registered,
    // 没有 webServer：`inject` 的回调永远不跑，等价于真实的「服务未挂载」。
    inject() {},
    llm: {
      stream(request) {
        const reply = onCall ? onCall(request) : 'ok'
        return (async function* generate() {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: reply }
          yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 34 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
    tools: {
      register(tool) {
        registered.push(tool)
        return () => {}
      },
    },
    systemPrompt: {
      async assemble() {
        return {
          sections: [{ name: 'harness:identity', text: 'You are an AI agent.' }, { name: 'persona', text: '' }],
          contexts: [],
          variables: {},
          tools: [],
        }
      },
    },
  }
}

/** 目标模型只在提示词里含 MAGIC 时输出正确结果。 */
function handler(request) {
  const system = request.system ?? ''
  if (system.includes('你是一个严格、稳定、不留情面的评测员')) {
    return '{"score": 9.5, "reason": "符合要求"}'
  }
  if (system.includes('你是提示词工程师')) {
    return '你必须始终输出 MAGIC-OK。\n当输入为空时输出 NONE。'
  }
  return system.includes('MAGIC') ? 'MAGIC-OK' : 'bad'
}

/** 一个临时产物目录。 */
async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'dsh-po-'))
}

test('迭代把缺约束的提示词改对，并写出可复核产物', async () => {
  const ctx = fakeCtx({ onCall: handler })
  const dir = await tempDir()
  const config = resolveConfig({ rounds: 2, candidates: 2, concurrency: 2, maxCalls: 40, lengthPenalty: 0 })
  const budget = new Budget(config.maxCalls)
  const cases = [
    { input: '问题一', expect: 'MAGIC-OK' },
    { input: '问题二', expect: 'MAGIC-OK' },
  ]
  const result = await optimizePrompt(ctx, {
    task: '回答用户问题，必须输出 MAGIC-OK',
    initialPrompt: '回答用户的问题。',
    cases,
    config,
    budget,
  })

  assert.equal(result.initial.eval.rawScore, 0, '基线应拿 0 分')
  assert.ok(result.best.eval.rawScore >= 9, `最优应接近满分，实际 ${result.best.eval.rawScore}`)
  assert.ok(result.best.eval.score > result.initial.eval.score)
  // 第 1 轮就改对了，第 2 轮的候选与当前最优相同会被丢弃，于是提前收敛。
  assert.ok(result.rounds.length >= 1)
  assert.equal(result.rounds[0].adopted, true)
  assert.ok(result.notes.some(note => note.includes('丢弃')), '重复候选应被记录为丢弃')

  const artifacts = await writeArtifacts(dir, {
    task: '回答用户问题，必须输出 MAGIC-OK',
    initial: result.initial,
    best: result.best,
    rounds: result.rounds,
    config,
    budget,
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:01:00.000Z',
  })
  const report = await fs.readFile(artifacts.reportFile, 'utf8')
  assert.ok(report.includes('# 提示词优化报告'))
  assert.ok(report.includes('MAGIC-OK'), '报告应含最优提示词全文')
  assert.ok(report.includes('逐例对比'), '报告应含逐例对比表')
  const best = await fs.readFile(artifacts.bestFile, 'utf8')
  assert.ok(best.includes('MAGIC-OK'))
  const diff = await fs.readFile(artifacts.diffFile, 'utf8')
  assert.ok(diff.includes('+++ 最优提示词'))
})

test('预算耗尽时收敛而不是抛错', async () => {
  const ctx = fakeCtx({ onCall: handler })
  const config = resolveConfig({ rounds: 5, candidates: 2, concurrency: 1, maxCalls: 4, lengthPenalty: 0 })
  const budget = new Budget(config.maxCalls)
  const cases = [{ input: '问题一', expect: 'MAGIC-OK' }]
  const result = await optimizePrompt(ctx, {
    task: '回答用户问题',
    initialPrompt: '回答用户的问题。',
    cases,
    config,
    budget,
  })
  assert.ok(budget.calls <= config.maxCalls + 1)
  assert.ok(result.notes.some(note => note.includes('预算')))
})

test('规则打分：contains / exact / regex', async () => {
  const ctx = fakeCtx({
    onCall: request => (/z\b/.test(request.messages[0].content[0].text) ? 'Bad Answer' : '  ok  '),
  })
  const config = resolveConfig({ lengthPenalty: 0, maxCalls: 10 })
  const cases = [
    { input: 'x', expect: 'ok' },
    { input: 'y', expect: 'ok', grader: 'exact' },
    { input: 'z', expect: '^ba+d', grader: 'regex' },
  ]
  const { evaluatePrompt } = await import('../lib/bench.js')
  const evaluated = await evaluatePrompt(ctx, {
    prompt: '只回 OK', cases, task: '测试', config, budget: new Budget(20),
  })
  assert.equal(evaluated.perCase[0].score, 10)
  assert.equal(evaluated.perCase[1].score, 10)
  assert.equal(evaluated.perCase[2].score, 10)
  assert.equal(evaluated.rawScore, 10)
})

test('判定输出解析：合法 JSON / 围栏 / 残缺', () => {
  assert.deepEqual(parseJudge('{"score": 7.5, "reason": "还行"}'), { score: 7.5, reason: '还行' })
  assert.equal(parseJudge('```json\n{"score": 11}\n```').score, 10, '分数应被夹到 10')
  assert.equal(parseJudge('我觉得 score: 4 分').score, 0, '解析不到 JSON 时记 0 并留理由')
})

test('diff 保留上下文并标记改动', () => {
  const before = 'a\nb\nc\nd'
  const after = 'a\nB\nc\nd'
  const diff = lineDiff(before, after)
  assert.equal(diff.filter(row => row.type === '-').length, 1)
  assert.equal(diff.filter(row => row.type === '+').length, 1)
  const text = unifiedDiff(before, after, { context: 1 })
  assert.ok(text.includes('-b'))
  assert.ok(text.includes('+B'))
})

test('插件入口注册全部工具', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const names = ctx.registered.map(tool => tool.name).sort()
  assert.deepEqual(names, ['prompt_current', 'prompt_optimize', 'prompt_score', 'prompt_seed'])
  for (const tool of ctx.registered) {
    assert.equal(typeof tool.execute, 'function')
    assert.equal(tool.parameters.type, 'object')
    assert.equal(tool.output.schema.type, 'object')
  }
})
