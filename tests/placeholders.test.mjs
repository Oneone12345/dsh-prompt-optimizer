/**
 * 「改写必须保留占位符」这条约定的执行测试。
 *
 * 覆盖两条路径：输入框改写（补救一次后仍丢失则报错）、候选生成（直接丢弃该候选）。
 * 关键断言是「违约时不产出结果」—— 而不是产出一个渲染期才炸的提示词。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { rewriteDraft } from '../lib/rewrite.js'
import { optimizePrompt } from '../lib/optimize.js'
import { resolveConfig } from '../lib/config.js'
import { Budget } from '../lib/llm.js'

/** 按调用序返回不同文本的假 llm。 */
function fakeCtx(replies) {
  let index = 0
  return {
    get calls() {
      return index
    },
    llm: {
      stream(request) {
        const reply = typeof replies === 'function' ? replies(request, index) : replies[Math.min(index, replies.length - 1)]
        index += 1
        return (async function* generate() {
          yield { type: 'text-delta', index: 0, text: reply }
          yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 6 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
  }
}

const BASE_CONFIG = resolveConfig({ lengthPenalty: 0, temperature: 0 })
const SOURCE = '按 {{style}} 的口气回答，注意 {{cwd}} 这个目录。'

test('改写保留占位符时一次通过，不做多余调用', async () => {
  const ctx = fakeCtx(['按 {{style}} 的口气回答，并在 {{cwd}} 目录内操作。'])
  const result = await rewriteDraft(ctx, {
    text: SOURCE,
    rewritePrompt: '改写',
    unlimitedTokens: false,
    provider: 'p',
    model: 'm',
  })
  assert.equal(result.calls, 1)
  assert.equal(result.repaired, false)
  assert.equal(ctx.calls, 1)
  assert.match(result.text, /\{\{cwd\}\}/)
})

test('占位符被写丢时补救一次，成功则标记 repaired', async () => {
  const ctx = fakeCtx(['按 {{style}} 的口气回答。', '按 {{style}} 的口气回答，注意 {{cwd}}。'])
  const result = await rewriteDraft(ctx, {
    text: SOURCE,
    rewritePrompt: '改写',
    unlimitedTokens: false,
    provider: 'p',
    model: 'm',
  })
  assert.equal(result.calls, 2)
  assert.equal(result.repaired, true)
  assert.match(result.text, /\{\{cwd\}\}/)
})

test('补救后仍丢占位符则抛 PLACEHOLDER_LOST，不返回半成品', async () => {
  const ctx = fakeCtx(['按 {{style}} 写。', '还是没有 {{cwd}}。'])
  await assert.rejects(
    () => rewriteDraft(ctx, {
      text: SOURCE,
      rewritePrompt: '改写',
      unlimitedTokens: false,
      provider: 'p',
      model: 'm',
    }),
    // 第二次补救产出的文本只保留了 cwd、丢掉了 style —— 报的正是被丢的那个。
    error => error.code === 'PLACEHOLDER_LOST' && /\{\{style\}\}/.test(error.message),
  )
})

test('候选生成阶段丢弃占位符的候选，不进评测', async () => {
  const ctx = {
    llm: {
      stream(request) {
        const system = request.system ?? ''
        let reply = '缺少占位符的改写结果'
        if (system.includes('你是提示词工程师')) reply = '按固定口气回答，不要占位符。'
        else if (system.includes('MAGIC')) reply = 'MAGIC-OK'
        return (async function* generate() {
          yield { type: 'text-delta', index: 0, text: reply }
          yield { type: 'usage', usage: { inputTokens: 2, outputTokens: 3 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
  }
  const budget = new Budget(40)
  const result = await optimizePrompt(ctx, {
    task: '按 {{style}} 回答',
    initialPrompt: '按 {{style}} 回答，必须输出 {{cwd}}。',
    cases: [{ input: '问一', expect: 'MAGIC-OK' }],
    config: { ...BASE_CONFIG, rounds: 2, candidates: 2, concurrency: 1 },
    budget,
  })

  assert.match(result.best.prompt, /\{\{style\}\}/, '最优版本必须保留原占位符')
  assert.match(result.best.prompt, /\{\{cwd\}\}/)
  assert.equal(result.best.prompt, result.initial.prompt, '违约候选不得被采纳')
  assert.ok(
    result.notes.some(note => note.includes('占位符')),
    `应记录丢弃原因，实际：${result.notes.join(' / ')}`,
  )
})
