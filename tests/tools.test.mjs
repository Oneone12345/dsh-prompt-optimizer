/**
 * 工具层测试：按 DSH 的方式真正调一次 `tool.execute()`，覆盖
 * 「读当前系统提示词 → 优化 → 落盘产物 → 返回摘要」这条完整链路。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../index.js'

// 隔离 $DSH_HOME：这些用例会跑完整的工具链路，基线文件必须写在临时目录，
// 不能污染真实的 ~/.dsh。
process.env.DSH_HOME = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-po-home-'))

/** 假上下文：llm.stream 走固定分支，systemPrompt 返回两段内容。 */
function fakeCtx() {
  const registered = []
  const ctx = {
    registered,
    // 没有 webServer：`inject` 的回调永远不跑，等价于真实的「服务未挂载」。
    inject() {},
    llm: {
      stream(request) {
        const system = request.system ?? ''
        let reply = system.includes('MAGIC') ? 'MAGIC-OK' : 'bad'
        if (system.includes('你是一个严格、稳定、不留情面的评测员')) {
          reply = '{"score": 10, "reason": "正确"}'
        } else if (system.includes('你是提示词工程师')) {
          reply = '始终输出 MAGIC-OK。'
        }
        return (async function* generate() {
          yield { type: 'text-delta', index: 0, text: reply }
          yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 7 } }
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
          sections: [
            { name: 'harness:identity', text: 'You are an AI agent.' },
            { name: 'persona', text: '回答要 {{style}}。' },
          ],
          contexts: [{ name: 'working-directory', text: '工作目录 /tmp' }],
          variables: { style: '简短' },
          tools: [],
        }
      },
    },
  }
  apply(ctx, {})
  return ctx
}

/** 取注册好的工具。 */
function toolOf(ctx, name) {
  const tool = ctx.registered.find(entry => entry.name === name)
  assert.ok(tool, `应已注册 ${name}`)
  return tool
}

test('prompt_current 读当前系统提示词并插值变量', async () => {
  const ctx = fakeCtx()
  const tool = toolOf(ctx, 'prompt_current')
  const value = await tool.execute({ scope: 'agent' }, {})
  assert.ok(value.prompt.includes('You are an AI agent.'))
  assert.ok(value.prompt.includes('回答要 简短。'), '已注册变量应被插值')
  assert.equal(value.sections.length, 2)
  assert.ok(value.summary.includes('工作目录'), '摘要里应提示运行期上下文')
  const rendered = tool.output.render({}, value)
  assert.equal(rendered[0].type, 'text')
})

test('prompt_optimize 以当前系统提示词为基线并写出产物', async () => {
  const ctx = fakeCtx()
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-po-tool-'))
  const tool = toolOf(ctx, 'prompt_optimize')
  const value = await tool.execute({
    task: '回答用户问题，必须输出 MAGIC-OK',
    source: 'current',
    cases: [
      { input: '问一', expect: 'MAGIC-OK' },
      { input: '问二', expect: 'MAGIC-OK' },
    ],
    rounds: 1,
    candidates: 1,
    outDir: dir,
  }, {})

  assert.equal(value.improved, true, value.summary)
  assert.ok(value.delta > 0)
  assert.equal(value.baseline.score, 0)
  assert.ok(value.best.score >= 9)
  assert.ok(value.summary.includes('优化完成'))
  const report = await fs.readFile(value.artifacts.reportFile, 'utf8')
  assert.ok(report.includes('当前系统提示词'), '报告应记录基线来源')
  const best = await fs.readFile(value.artifacts.bestFile, 'utf8')
  assert.ok(best.includes('MAGIC-OK'))
})

test('prompt_score 只评测不改写，并按分排名', async () => {
  const ctx = fakeCtx()
  const tool = toolOf(ctx, 'prompt_score')
  const value = await tool.execute({
    task: '回答用户问题',
    prompts: ['回答用户的问题。', '你必须输出 MAGIC-OK。'],
    cases: [{ input: '问一', expect: 'MAGIC-OK' }],
  }, {})
  assert.equal(value.results.length, 2)
  assert.equal(value.best, 2, '含 MAGIC 的那条应胜出')
  assert.ok(value.results[1].score > value.results[0].score)
  assert.ok(value.summary.includes('最优：#2'))
})

test('缺用例时给出可读错误', async () => {
  const ctx = fakeCtx()
  const tool = toolOf(ctx, 'prompt_optimize')
  await assert.rejects(
    () => tool.execute({ task: 'x', prompt: '写点东西' }, {}),
    /需要至少 1 条评测用例/,
  )
})
