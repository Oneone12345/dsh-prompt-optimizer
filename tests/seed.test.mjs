/**
 * `prompt_seed` 的测试：解析、修复路径、以及「种子 → 闭环」整条链。
 *
 * 假模型按 system 分流：种子生成器回 JSON，候选重写器回一句含 MAGIC 的提示词，
 * 目标模型只在 system 含 MAGIC 时给对答案 —— 这样基线 0 分、闭环必然改对，
 * 「种子有没有真的接进现有流程」是可验证的，不靠人肉看输出。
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
import {
  SEED_REPAIR_SYSTEM,
  SEED_SYSTEM,
  buildSeedUser,
  generateSeed,
  normalizePair,
  parseSeed,
} from '../lib/seed.js'
import { resolveConfig } from '../lib/config.js'
import { Budget } from '../lib/llm.js'

/** 合法种子 JSON。 */
const VALID_SEED = JSON.stringify({
  prompt: '回答用户问题。',
  cases: [
    { input: '问一', expect: 'MAGIC-OK' },
    { input: '问二', expect: 'MAGIC-OK' },
    { input: '问三', expect: 'MAGIC-OK' },
  ],
})

/** 假上下文：按 system 分流回复。 */
function fakeCtx({ onCall } = {}) {
  const registered = []
  return {
    registered,
    inject() {},
    llm: {
      stream(request) {
        const system = request.system ?? ''
        let reply = system.includes('MAGIC') ? 'MAGIC-OK' : 'bad'
        if (system.startsWith(SEED_SYSTEM)) reply = onCall ? onCall('seed', request) : VALID_SEED
        else if (system.startsWith(SEED_REPAIR_SYSTEM)) reply = onCall ? onCall('repair', request) : VALID_SEED
        else if (system.includes('你是提示词工程师')) reply = '你必须始终输出 MAGIC-OK。'
        else if (system.includes('你是一个严格、稳定、不留情面的评测员')) reply = '{"score": 10, "reason": "正确"}'
        return (async function* generate() {
          yield { type: 'text-delta', index: 0, text: reply }
          yield { type: 'usage', usage: { inputTokens: 8, outputTokens: 12 } }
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
        return { sections: [], contexts: [], variables: {}, tools: [] }
      },
    },
  }
}

/** 取注册好的工具。 */
function toolOf(ctx, name) {
  const tool = ctx.registered.find(entry => entry.name === name)
  assert.ok(tool, `应已注册 ${name}`)
  return tool
}

test('parseSeed 能吃掉围栏、散文包裹与别名字段', () => {
  assert.deepEqual(parseSeed(VALID_SEED).prompt, '回答用户问题。')
  assert.equal(parseSeed(`好的：\n\`\`\`json\n${VALID_SEED}\n\`\`\``).cases.length, 3)
  const alias = parseSeed('{"system": "' + '一'.repeat(30) + '", "cases": []}')
  assert.equal(alias.cases.length, 0)
})

test('parseSeed 给缺判据的用例补默认 rubric，并去重', () => {
  const parsed = parseSeed(JSON.stringify({
    prompt: '把用户的话改写成三点。',
    cases: [
      { input: '同一句' },
      { input: '同一句' },
      { input: '   ' },
      { input: '另一句', rubric: '必须三点' },
    ],
  }), '改写成三点')
  assert.equal(parsed.cases.length, 2)
  assert.match(parsed.cases[0].rubric, /改写成三点/)
  assert.equal(parsed.cases[1].rubric, '必须三点')
})

test('parseSeed 对非法结构抛 SEED_PARSE', () => {
  // 只校验结构：短 prompt 是合法的（质量交给评测闭环），所以这里不拿长度当门槛。
  for (const bad of ['没有 JSON', '{"prompt": ""}', '{"cases": []}', '[]']) {
    const error = (() => {
      try {
        parseSeed(bad)
      } catch (thrown) {
        return thrown
      }
      return undefined
    })()
    assert.ok(error, `应拒绝 ${bad}`)
    assert.equal(error.code, 'SEED_PARSE')
  }
})

test('normalizePair 接受字符串与别名字段，丢弃空原稿', () => {
  assert.deepEqual(normalizePair('原稿', 0), { draft: '原稿', improved: '', why: '' })
  assert.deepEqual(
    normalizePair({ original: '原', after: '改', reason: '因为' }, 1),
    { draft: '原', improved: '改', why: '因为' },
  )
  assert.equal(normalizePair({ improved: '只有改法' }, 2), undefined)
  assert.equal(normalizePair(null, 3), undefined)
})

test('buildSeedUser 有对照时要求从对照归纳，无对照时说明从任务推断', () => {
  const withPairs = buildSeedUser({
    task: '改写成三点',
    pairs: [{ draft: '原稿', improved: '改后', why: '更短' }],
    caseCount: 3,
  })
  assert.match(withPairs, /对照 1/)
  assert.match(withPairs, /用户在改什么、为什么改/)
  assert.match(withPairs, /3 条/)

  const withoutPairs = buildSeedUser({ task: '改写成三点', pairs: [], caseCount: 2 })
  assert.match(withoutPairs, /无。用户没给对照/)
  assert.match(withoutPairs, /从任务里推断/)
  assert.match(withoutPairs, /2 条/)
})

test('generateSeed 首次失败时只修格式，成功则标记 repaired', async () => {
  let seedCalls = 0
  const ctx = fakeCtx({
    onCall: (kind) => {
      if (kind === 'seed') {
        seedCalls += 1
        return '这不是 JSON，只是一段散文。'
      }
      return VALID_SEED
    },
  })
  const config = resolveConfig({ lengthPenalty: 0 })
  const budget = new Budget(20)
  const seed = await generateSeed(ctx, {
    task: '回答问题',
    pairs: [],
    caseCount: 3,
    config,
    budget,
  })
  assert.equal(seedCalls, 1)
  assert.equal(seed.repaired, true)
  assert.equal(seed.calls, 2)
  assert.equal(seed.prompt, '回答用户问题。')
  assert.equal(budget.calls, 2)
})

test('两次都拿不到结构时抛 SEED_PARSE，而不是静默吞掉', async () => {
  const ctx = fakeCtx({ onCall: () => '还是散文' })
  const config = resolveConfig({ lengthPenalty: 0 })
  await assert.rejects(
    () => generateSeed(ctx, { task: 'x', pairs: [], caseCount: 3, config, budget: new Budget(10) }),
    error => error.code === 'SEED_PARSE',
  )
})

test('prompt_seed 生成种子后接进闭环，接受的提示词比种子强', async () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-po-seed-'))
  const tool = toolOf(ctx, 'prompt_seed')

  const value = await tool.execute({
    task: '回答用户问题，必须输出 MAGIC-OK',
    pairs: [{ draft: '回答一下', improved: '必须输出 MAGIC-OK', why: '格式要固定' }],
    cases: 3,
    rounds: 1,
    candidates: 1,
    outDir: dir,
  }, {})

  assert.equal(value.seed.repaired, false)
  assert.equal(value.seed.cases.length, 3)
  assert.equal(value.optimized.baseline, 0, '种子不含 MAGIC，应得 0 分')
  assert.ok(value.optimized.best >= 9, `闭环应改对，实际 ${value.optimized.best}`)
  assert.ok(value.optimized.delta > 0)
  assert.match(value.summary, /种子已生成/)
  assert.match(value.summary, /闭环：/)

  const seedText = await fs.readFile(path.join(dir, 'seed.md'), 'utf8')
  assert.match(seedText, /回答用户问题/)
  const casesText = await fs.readFile(path.join(dir, 'cases.jsonl'), 'utf8')
  assert.equal(casesText.trim().split('\n').length, 3)
  const report = await fs.readFile(value.optimized.artifacts.reportFile, 'utf8')
  assert.match(report, /prompt_seed 生成的种子/, '报告应记录基线来自种子生成')
})

test('optimize=false 时只产出种子与用例，不进闭环', async () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-po-seed-only-'))
  const tool = toolOf(ctx, 'prompt_seed')

  const value = await tool.execute({
    task: '回答用户问题',
    optimize: false,
    outDir: dir,
  }, {})

  assert.equal(value.optimized, undefined)
  assert.equal(value.finalPrompt, value.seed.prompt)
  assert.match(value.summary, /未跑闭环/)
  assert.ok(await fs.stat(path.join(dir, 'seed.md')))
  assert.ok(await fs.stat(path.join(dir, 'cases.jsonl')))
})

test('prompt_seed 拒绝空任务与超长任务', async () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const tool = toolOf(ctx, 'prompt_seed')
  await assert.rejects(() => tool.execute({ task: '   ' }, {}), /需要 task/)
  await assert.rejects(() => tool.execute({ task: 'a'.repeat(4001) }, {}), /超过上限/)
})

test('四个工具全部注册且 schema 可用', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const names = ctx.registered.map(tool => tool.name).sort()
  assert.deepEqual(names, ['prompt_current', 'prompt_optimize', 'prompt_score', 'prompt_seed'])
  for (const tool of ctx.registered) {
    assert.equal(tool.parameters.type, 'object')
    assert.equal(tool.output.schema.type, 'object')
  }
})
