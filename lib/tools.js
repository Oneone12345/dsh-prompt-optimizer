/**
 * 三个工具的声明与实现。
 *
 * 这里手写 `ToolDefinition`（不用 `defineTool`），参数与输出都是注册表直接接受的
 * JSON Schema 子集，因此插件不 import 任何 `@deepseek-ai/*` 包。
 *
 * 为什么坚持不 import：DSH 的插件是 pnpm 装进 profile 的普通包，一旦某条
 * bare specifier 解析不到，模块求值就会在 apply 阶段抛错，整条 fiber FAILED。
 * 工具定义只有 name / description / parameters / output / execute 五个字段，
 * 自己拼出来比赌解析更稳。
 */
import path from 'node:path'
import fs from 'node:fs/promises'

import { resolveConfig, resolveOutDir } from './config.js'
import { Budget } from './llm.js'
import { evaluatePrompt, loadCasesFile, normalizeCase } from './bench.js'
import { optimizePrompt } from './optimize.js'
import { writeArtifacts, clip } from './render.js'
import { PAIR_LIMIT, TASK_LIMIT, generateSeed, normalizePair } from './seed.js'
import { baselineKey, compareWithBaseline, readBaseline, saveBaseline } from './baselines.js'
import { writeRunIndex } from './runs.js'

/** 文本结果块的构造。 */
const text = value => [{ type: 'text', text: value }]

/** 用例数组的参数 schema（评测集）。 */
const CASE_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      input: { type: 'string' },
      expect: { type: 'string' },
      rubric: { type: 'string' },
      grader: { type: 'string', enum: ['exact', 'contains', 'regex', 'llm'] },
      caseInsensitive: { type: 'boolean' },
    },
  },
}

/** 所有工具共用的模型路由参数。 */
const ROUTE_PROPS = {
  provider: { type: 'string' },
  model: { type: 'string' },
  judgeProvider: { type: 'string' },
  judgeModel: { type: 'string' },
  concurrency: { type: 'integer' },
  maxCalls: { type: 'integer' },
  lengthPenalty: { type: 'number' },
}

/** 只挑出显式给出的路由/预算覆盖项，避免把 undefined 覆盖进配置。 */
function pickOverrides(args) {
  const out = {}
  for (const key of Object.keys(ROUTE_PROPS)) {
    if (args[key] !== undefined) out[key] = args[key]
  }
  return out
}

/** 容忍式的变量插值：只替换已注册的 `{{name}}`，未注册的原样保留。 */
function interpolateTolerant(source, variables) {
  return String(source).replace(/\{\{([a-z][a-z0-9_]*)\}\}/g, (whole, name) => {
    const value = variables?.[name]
    return typeof value === 'string' ? value : whole
  })
}

/** 把组装结果渲染成文本（与 DSH 自己的渲染规则一致的容错版）。 */
function renderAssembly(assembly) {
  const variables = assembly.variables ?? {}
  const sections = (assembly.sections ?? [])
    .map(section => section.interpolate === false ? section.text : interpolateTolerant(section.text, variables))
    .filter(value => value !== '')
  const contexts = (assembly.contexts ?? [])
    .map(item => item.interpolate === false ? item.text : interpolateTolerant(item.text, variables))
    .filter(value => value !== '')
  const contextHeader = contexts.length === 0
    ? ''
    : `Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\n\n${contexts.join('\n\n')}`
  return {
    prompt: sections.join('\n\n'),
    runtimeContext: contextHeader,
    sections: (assembly.sections ?? []).map(section => ({ name: section.name, chars: section.text.length })),
  }
}

/** 读当前 agent（或全局）组装后的系统提示词。 */
async function readCurrentPrompt(ctx, exec, scopeMode) {
  // 同样走 `ctx.get()`：systemPrompt 是可选服务，直接读会触发 inject 检查。
  const systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : ctx.systemPrompt
  if (!systemPrompt || typeof systemPrompt.assemble !== 'function') {
    throw new Error('systemPrompt 服务未挂载：读当前系统提示词需要 @deepseek-ai/dsh-system-prompt')
  }
  const scoped = scopeMode !== 'global' && exec.agent !== undefined
  const assembly = await systemPrompt.assemble({
    ...scoped ? { agent: exec.agent, scope: exec.agent } : {},
    ...exec.signal === undefined ? {} : { signal: exec.signal },
  })
  return renderAssembly(assembly)
}

/** 汇总一次评测的关键数字。 */
function summarizeEval(evaluated, cases) {
  const worst = [...evaluated.perCase].sort((a, b) => a.score - b.score).slice(0, 3)
  return {
    score: Number(evaluated.score.toFixed(2)),
    rawScore: Number(evaluated.rawScore.toFixed(2)),
    chars: evaluated.chars,
    cases: cases.length,
    passCount: evaluated.perCase.filter(item => item.score >= 7).length,
    worst: worst.map(item => `#${item.index + 1} ${item.score.toFixed(1)}：${clip(item.reason, 50)}`),
  }
}

/**
 * 在跑闭环之前，把「上次最优」放到**当前这批用例**上重跑一遍。
 *
 * 必须用当前用例，否则比的是两把尺子。读不到基线或重跑失败（预算/调用错误）
 * 就跳过对照 —— 基线是增强项，不能因为它让本次优化失败。
 *
 * @param {object} ctx - Cordis 上下文。
 * @param {object} options - 参数。
 * @returns {Promise<{key: string, baseline: object | undefined}>} 基线键与重跑结果。
 */
async function measureBaseline(ctx, { task, cases, config, budget, signal }) {
  const key = baselineKey(task, cases)
  const stored = readBaseline(key)
  if (stored === undefined) return { key, baseline: undefined }
  try {
    const replay = await evaluatePrompt(ctx, {
      prompt: stored.prompt, cases, task, config, budget, signal,
    })
    return { key, baseline: { replay: replay.score, at: stored.at } }
  } catch {
    return { key, baseline: undefined }
  }
}

/**
 * 闭环结束后与基线对照，并在更高时更新基线。
 * @param {object} options - 参数。
 * @param {string} options.key - 基线键。
 * @param {object} options.regression - {@link measureBaseline} 的结果。
 * @param {object} options.best - 闭环最优结果（含 `eval`）。
 * @param {string} options.task - 任务描述。
 * @param {boolean} options.enabled - 是否启用回归对照。
 * @returns {{regression: object, baselineUpdated: boolean} | undefined} 对照结果。
 */
function settleBaseline({ key, regression, best, task, enabled }) {
  if (!enabled || key === '') return undefined
  // 无论有没有旧基线都要写：第一次运行的作用就是立下基准。
  const saved = saveBaseline(key, {
    prompt: best.prompt,
    score: best.eval.score,
    rawScore: best.eval.rawScore,
    chars: best.eval.chars,
    task,
  })
  if (regression === undefined) return { baselineUpdated: saved.updated }
  const compared = compareWithBaseline(best.eval.score, regression.replay)
  return { regression: { ...regression, ...compared }, baselineUpdated: saved.updated }
}

/**
 * 工具：迭代优化一条提示词。
 * @param {object} ctx - Cordis 上下文。
 * @param {object} rowConfig - 插件行的 config。
 * @returns {object} ToolDefinition。
 */
export function createOptimizeTool(ctx, rowConfig, baseDir) {
  return {
    name: 'prompt_optimize',
    description: [
      '在评测集上迭代优化一条系统提示词：每轮生成多个候选 → 逐例打分 → 保留最优 → 用失分理由驱动下一轮改写。',
      '最终产出最优提示词、Markdown 报告（逐轮/逐例对比）与 diff，路径一并返回。',
      '有唯一正确答案时给 expect（默认按 contains 判定）；没有唯一答案时不给 expect，改用判定模型按 rubric 打 0–10 分。',
      'prompt 省略或 source=current 时，以当前 agent 组装后的系统提示词作为基线。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: '任务说明：这条提示词要让模型干什么、什么算做对了。写得越具体，判定越稳。',
        },
        prompt: { type: 'string', description: '初始提示词。省略则用当前系统提示词。' },
        source: { type: 'string', enum: ['text', 'current'], description: 'text=用 prompt 字段；current=用当前系统提示词。' },
        cases: CASE_SCHEMA,
        casesFile: { type: 'string', description: '评测集文件（JSON 数组或 JSONL），与 cases 合并。' },
        regression: { type: 'boolean', description: '与上次同任务同用例的最优结果对照，默认 true。' },
        rounds: { type: 'integer', description: '迭代轮数，默认取插件配置。' },
        candidates: { type: 'integer', description: '每轮候选数，默认取插件配置。' },
        temperature: { type: 'number', description: '候选生成的采样温度。' },
        outDir: { type: 'string', description: '产物目录；省略则用 <cwd>/.dsh-prompt-optimizer/<时间戳>。' },
        ...ROUTE_PROPS,
      },
      required: ['task'],
    },
    output: { schema: { type: 'object' }, render: (_args, value) => text(value.summary) },
    async execute(args, exec) {
      const config = resolveConfig(rowConfig, pickOverrides(args))
      config.rounds = Number.isInteger(args.rounds) ? args.rounds : config.rounds
      config.candidates = Number.isInteger(args.candidates) ? args.candidates : config.candidates
      if (typeof args.temperature === 'number') config.temperature = args.temperature

      const fileCases = typeof args.casesFile === 'string' && args.casesFile !== ''
        ? await loadCasesFile(path.resolve(baseDir, args.casesFile))
        : []
      const cases = [...(args.cases ?? []), ...fileCases]
        .map(normalizeCase)
        .filter(item => item.input.trim() !== '')
      if (cases.length === 0) {
        throw new Error('需要至少 1 条评测用例：给 cases（数组）或 casesFile（JSON/JSONL 路径）')
      }

      const useCurrent = args.source === 'current' || (args.prompt === undefined || args.prompt === '')
      let initialPrompt = typeof args.prompt === 'string' ? args.prompt : ''
      let scopeLabel
      if (useCurrent) {
        const current = await readCurrentPrompt(ctx, exec, 'agent')
        initialPrompt = current.prompt
        scopeLabel = `当前系统提示词（${current.sections.length} 段，${current.prompt.length} 字符）`
      }
      if (initialPrompt.trim() === '') throw new Error('初始提示词为空：给 prompt 或改用 source=current')

      const budget = new Budget(config.maxCalls)
      const regressionEnabled = args.regression !== false
      const startedAt = new Date().toISOString()

      // 先测基线再跑闭环：基线的分数必须落在同一批用例上才可比。
      const measured = regressionEnabled
        ? await measureBaseline(ctx, { task: args.task, cases, config, budget, signal: exec.signal })
        : { key: '', baseline: undefined }

      const result = await optimizePrompt(ctx, {
        task: args.task,
        initialPrompt,
        cases,
        config,
        budget,
        signal: exec.signal,
      })

      const stamp = startedAt.replace(/[:.]/g, '-')
      const dir = args.outDir !== undefined && args.outDir !== ''
        ? path.resolve(args.outDir)
        : path.join(resolveOutDir(config, baseDir), stamp)

      const settled = settleBaseline({
        key: measured.key,
        regression: measured.baseline,
        best: result.best,
        task: args.task,
        enabled: regressionEnabled,
      })

      const artifacts = await writeArtifacts(dir, {
        task: args.task,
        initial: result.initial,
        best: result.best,
        rounds: result.rounds,
        config,
        budget,
        startedAt,
        finishedAt: new Date().toISOString(),
        scopeLabel,
        regression: settled === undefined ? undefined : settled.regression,
      })
      await fs.writeFile(
        path.join(dir, 'baseline.md'),
        `${result.initial.prompt}\n`,
        'utf8',
      )

      const baseline = summarizeEval(result.initial.eval, cases)
      const best = summarizeEval(result.best.eval, cases)
      const delta = Number((best.score - baseline.score).toFixed(2))
      const improved = delta > 0
      const notes = result.notes ?? []
      const bestText = result.best.prompt.length <= 8000
        ? result.best.prompt
        : `${result.best.prompt.slice(0, 8000)}\n…（已截断，全文见 ${artifacts.bestFile}）`

      const summary = [
        improved
          ? `✅ 优化完成：${baseline.score} → ${best.score}（${delta > 0 ? '+' : ''}${delta}，0–10 制，含长度惩罚）`
          : `⚠️ 未找到更优版本：基线 ${baseline.score}，最优 ${best.score}（${delta}）。先别采纳，见报告里的判断。`,
        settled === undefined || settled.regression === undefined
          ? ''
          : `${settled.regression.regressed ? '⛔' : '📌'} 回归基线：上次最优在当前用例上 ${settled.regression.replay.toFixed(2)}，本次 ${best.score}（${settled.regression.verdict}）${settled.baselineUpdated ? '；基线已更新' : ''}`,
        `- 用例 ${cases.length} 条；调用 ${budget.calls}/${budget.maxCalls} 次（in ${budget.inputTokens} / out ${budget.outputTokens} tok${budget.reasoningTokens > 0 ? ` / 推理 ${budget.reasoningTokens}` : ''}）`,
        `- 字符：${baseline.chars} → ${best.chars}（惩罚 −${(config.lengthPenalty * (best.chars / 1000)).toFixed(2)}）`,
        baseline.worst.length > 0 ? `- 基线最差：${baseline.worst.join('；')}` : '',
        `- 报告：${artifacts.reportFile}`,
        `- 最优提示词：${artifacts.bestFile}`,
        `- 基线原文：${path.join(dir, 'baseline.md')}`,
        `- diff：${artifacts.diffFile}`,
        `- 逐轮明细：${artifacts.roundsFile}`,
        notes.length > 0 ? `- 过程说明：${notes.join(' / ')}` : '',
        '',
        '最优提示词全文：',
        '```text',
        bestText,
        '```',
      ].filter(line => line !== '').join('\n')

      return {
        summary,
        improved,
        delta,
        baseline,
        best,
        artifacts: { ...artifacts, baselineFile: path.join(dir, 'baseline.md') },
        calls: budget.calls,
        notes,
        ...settled === undefined ? {} : {
          baselineUpdated: settled.baselineUpdated,
          ...settled.regression === undefined ? {} : { regression: settled.regression },
        },
      }
    },
  }
}

/**
 * 工具：从任务描述（+ 真实改写对照）生成种子提示词，并直接接入评测闭环。
 *
 * 与 `prompt_optimize` 的分工：那个需要一个现成的初始提示词与评测集，
 * 这个负责把它们造出来 —— 冷启动时先跑这个，再让闭环去搜。
 * @param {object} ctx - Cordis 上下文。
 * @param {object} rowConfig - 插件行的 config。
 * @param {string} baseDir - 产物根目录。
 * @returns {object} ToolDefinition。
 */
export function createSeedTool(ctx, rowConfig, baseDir) {
  return {
    name: 'prompt_seed',
    description: [
      '从任务描述（以及可选的「原稿 → 改后」真实对照）生成一份可直接使用的提示词种子，并附上能判定它好坏的评测用例。',
      '默认接着跑评测闭环（optimize=true），用生成的用例给种子打分并迭代；最终产出 seed.md、cases.jsonl 与优化报告。',
      '冷启动场景先用这个；已有提示词与评测集时直接用 prompt_optimize。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: '任务说明：这条提示词要让模型干什么、什么算做对了。写得越具体，种子和用例越靠谱。',
        },
        pairs: {
          type: 'array',
          description: '真实改写对照：draft 是你原来的写法，improved 是你希望的样子，why 是改动原因。有对照时规则从对照归纳，没有则从任务推断。',
          items: {
            type: 'object',
            properties: {
              draft: { type: 'string', description: '原稿（必填）' },
              improved: { type: 'string', description: '你希望的改法（可省，省了当反面样本）' },
              why: { type: 'string', description: '为什么这样改（可省）' },
            },
          },
        },
        style: { type: 'string', description: '额外风格要求，例如「保留口语」「不要分点」。' },
        cases: { type: 'integer', description: '期望生成的用例条数，默认 3（上限 10）。' },
        optimize: { type: 'boolean', description: '生成后是否接着跑评测闭环，默认 true。' },
        regression: { type: 'boolean', description: '与上次同任务同用例的最优结果对照，默认 true。' },
        rounds: { type: 'integer', description: '闭环轮数，默认取插件配置。' },
        candidates: { type: 'integer', description: '每轮候选数，默认取插件配置。' },
        outDir: { type: 'string', description: '产物目录；省略则用 <产物根>/<时间戳>-seed。' },
        ...ROUTE_PROPS,
      },
      required: ['task'],
    },
    output: { schema: { type: 'object' }, render: (_args, value) => text(value.summary) },
    async execute(args, exec) {
      const task = typeof args.task === 'string' ? args.task.trim() : ''
      if (task === '') throw new Error('需要 task：说明这条提示词要让模型干什么、什么算做对了')
      if (task.length > TASK_LIMIT) {
        throw new Error(`task 有 ${task.length} 字符，超过上限 ${TASK_LIMIT}；请先压缩成「目标 + 判据」`)
      }

      const config = resolveConfig(rowConfig, pickOverrides(args))
      if (Number.isInteger(args.rounds)) config.rounds = args.rounds
      if (Number.isInteger(args.candidates)) config.candidates = args.candidates

      const pairs = (Array.isArray(args.pairs) ? args.pairs : [])
        .slice(0, PAIR_LIMIT)
        .map(normalizePair)
        .filter(pair => pair !== undefined)
      const caseCount = Number.isInteger(args.cases) && args.cases > 0
        ? Math.min(args.cases, 10)
        : 3
      const wantOptimize = args.optimize !== false

      const budget = new Budget(config.maxCalls)
      const startedAt = new Date().toISOString()
      const seed = await generateSeed(ctx, {
        task,
        pairs,
        style: args.style,
        caseCount,
        config,
        budget,
        signal: exec.signal,
      })

      const stamp = startedAt.replace(/[:.]/g, '-')
      const dir = args.outDir !== undefined && args.outDir !== ''
        ? path.resolve(args.outDir)
        : path.join(resolveOutDir(config, baseDir), `${stamp}-seed`)
      await fs.mkdir(dir, { recursive: true })
      const seedFile = path.join(dir, 'seed.md')
      const casesFile = path.join(dir, 'cases.jsonl')
      await fs.writeFile(seedFile, `${seed.prompt}\n`, 'utf8')
      await fs.writeFile(
        casesFile,
        `${seed.cases.map(item => JSON.stringify(item)).join('\n')}\n`,
        'utf8',
      )

      const lines = [
        `🌱 种子已生成：${seed.prompt.length} 字符，用例 ${seed.cases.length} 条`
          + `（${pairs.length > 0 ? `${pairs.length} 对参考对照` : '无对照，规则从任务推断'}）`,
        `- 种子生成调用：${seed.calls} 次${seed.repaired ? '（含 1 次格式修复）' : ''}`,
        seed.cases.length < caseCount
          ? `- 注意：要求 ${caseCount} 条用例，实际拿到 ${seed.cases.length} 条`
          : '',
        `- 种子：${seedFile}`,
        `- 用例：${casesFile}`,
      ].filter(line => line !== '')

      const result = { seed: { prompt: seed.prompt, cases: seed.cases, repaired: seed.repaired, calls: seed.calls }, calls: budget.calls }

      if (wantOptimize) {
        const regressionEnabled = args.regression !== false
        const measured = regressionEnabled
          ? await measureBaseline(ctx, { task, cases: seed.cases, config, budget, signal: exec.signal })
          : { key: '', baseline: undefined }

        const optimized = await optimizePrompt(ctx, {
          task,
          initialPrompt: seed.prompt,
          cases: seed.cases,
          config,
          budget,
          signal: exec.signal,
        })

        const settled = settleBaseline({
          key: measured.key,
          regression: measured.baseline,
          best: optimized.best,
          task,
          enabled: regressionEnabled,
        })

        const artifacts = await writeArtifacts(dir, {
          task,
          initial: optimized.initial,
          best: optimized.best,
          rounds: optimized.rounds,
          config,
          budget,
          startedAt,
          finishedAt: new Date().toISOString(),
          scopeLabel: 'prompt_seed 生成的种子',
          regression: settled === undefined ? undefined : settled.regression,
        })
        const delta = Number((optimized.best.eval.score - optimized.initial.eval.score).toFixed(2))
        lines.push(
          delta > 0
            ? `- 闭环：${optimized.initial.eval.score.toFixed(2)} → ${optimized.best.eval.score.toFixed(2)}（+${delta}，${optimized.rounds.length} 轮）`
            : `- 闭环：种子即最优（${optimized.best.eval.score.toFixed(2)} 分，${optimized.rounds.length} 轮未超越）`,
          settled === undefined || settled.regression === undefined
            ? ''
            : `${settled.regression.regressed ? '⛔' : '📌'} 回归基线：上次最优在当前用例上 ${settled.regression.replay.toFixed(2)}，本次 ${optimized.best.eval.score.toFixed(2)}（${settled.regression.verdict}）`,
          `- 报告：${artifacts.reportFile}`,
          `- 最优提示词：${artifacts.bestFile}`,
          `- diff：${artifacts.diffFile}`,
          optimized.notes.length > 0 ? `- 过程说明：${optimized.notes.join(' / ')}` : '',
        )
        result.optimized = {
          baseline: Number(optimized.initial.eval.score.toFixed(2)),
          best: Number(optimized.best.eval.score.toFixed(2)),
          delta,
          rounds: optimized.rounds.length,
          artifacts,
        }
        result.bestPrompt = optimized.best.prompt
        result.finalPrompt = optimized.best.prompt
      } else {
        result.finalPrompt = seed.prompt
        await writeRunIndex(dir, {
          kind: 'seed',
          startedAt,
          finishedAt: new Date().toISOString(),
          task: task.slice(0, 400),
          provider: config.provider,
          model: config.model,
          baseline: null,
          best: null,
          delta: null,
          rounds: 0,
          calls: budget.calls,
          cases: seed.cases.length,
        })
        lines.push('- 未跑闭环（optimize=false）：先用 `prompt_score` 复核，再决定要不要进 `prompt_optimize`')
      }

      const shown = result.finalPrompt
      lines.push(
        '',
        wantOptimize ? '采纳的提示词全文（闭环最优）：' : '种子提示词全文：',
        '```text',
        shown.length <= 8000 ? shown : `${shown.slice(0, 8000)}\n…（已截断，全文见上文产物路径）`,
        '```',
        '',
        `- 本次共 ${budget.calls}/${budget.maxCalls} 次模型调用（in ${budget.inputTokens} / out ${budget.outputTokens} tok）`,
      )

      result.summary = lines.filter(line => line !== '').join('\n')
      result.artifacts = { dir, seedFile, casesFile }
      result.calls = budget.calls
      return result
    },
  }
}

/**
 * 工具：只评测不优化（A/B 对比、回归复核）。
 * @param {object} ctx - Cordis 上下文。
 * @param {object} rowConfig - 插件行的 config。
 * @returns {object} ToolDefinition。
 */
export function createScoreTool(ctx, rowConfig, baseDir) {
  return {
    name: 'prompt_score',
    description: '在评测集上评测一组提示词，返回每条提示词的平均分与逐例得分。用于 A/B 对比或改造后的回归复核，不做任何改写。',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '任务说明，判定模型据此打分。' },
        prompts: { type: 'array', items: { type: 'string' }, description: '待评测的提示词（1–8 条）。' },
        cases: CASE_SCHEMA,
        casesFile: { type: 'string', description: '评测集文件（JSON 数组或 JSONL）。' },
        ...ROUTE_PROPS,
      },
      required: ['task', 'prompts'],
    },
    output: { schema: { type: 'object' }, render: (_args, value) => text(value.summary) },
    async execute(args, exec) {
      const config = resolveConfig(rowConfig, pickOverrides(args))
      const fileCases = typeof args.casesFile === 'string' && args.casesFile !== ''
        ? await loadCasesFile(path.resolve(baseDir, args.casesFile))
        : []
      const cases = [...(args.cases ?? []), ...fileCases]
        .map(normalizeCase)
        .filter(item => item.input.trim() !== '')
      if (cases.length === 0) throw new Error('需要至少 1 条评测用例')
      const prompts = (args.prompts ?? []).filter(item => typeof item === 'string' && item.trim() !== '')
      if (prompts.length === 0) throw new Error('需要至少 1 条待评测提示词')

      const budget = new Budget(config.maxCalls)
      const results = []
      for (const [index, prompt] of prompts.entries()) {
        const evaluated = await evaluatePrompt(ctx, {
          prompt, cases, task: args.task, config, budget, signal: exec.signal,
        })
        results.push({
          index: index + 1,
          chars: evaluated.chars,
          score: Number(evaluated.score.toFixed(2)),
          rawScore: Number(evaluated.rawScore.toFixed(2)),
          perCase: evaluated.perCase.map(item => ({ index: item.index + 1, score: item.score, reason: item.reason })),
        })
      }
      const ranked = [...results].sort((a, b) => b.score - a.score)
      const summary = [
        `评测完成：${prompts.length} 条提示词 × ${cases.length} 条用例；调用 ${budget.calls} 次。`,
        ...ranked.map(item => `- #${item.index}：${item.score}（原始 ${item.rawScore}，${item.chars} 字符）`
          + (item.perCase.some(entry => entry.score < 7)
            ? `；失分例：${item.perCase.filter(entry => entry.score < 7).map(entry => `#${entry.index} ${entry.score}`).join(' ')}`
            : '')),
        `- 最优：#${ranked[0].index}`,
      ].join('\n')
      return { summary, results, best: ranked[0].index }
    },
  }
}

/**
 * 工具：读当前组装好的系统提示词。
 * @param {object} ctx - Cordis 上下文。
 * @returns {object} ToolDefinition。
 */
export function createCurrentTool(ctx) {
  return {
    name: 'prompt_current',
    description: '读出当前会话（或全局）组装好的系统提示词：分段清单 + 全文 + 运行期上下文快照。用于先看清现有提示词再决定怎么优化。',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['agent', 'global'], description: 'agent=当前 agent 作用域；global=只看全局层。默认 agent。' },
        includeText: { type: 'boolean', description: '是否返回提示词全文，默认 true。' },
        maxChars: { type: 'integer', description: '全文最大返回字符数，默认 24000；超出截断并给出字数。' },
      },
    },
    output: { schema: { type: 'object' }, render: (_args, value) => text(value.summary) },
    async execute(args, exec) {
      const scopeMode = args.scope === 'global' ? 'global' : 'agent'
      const current = await readCurrentPrompt(ctx, exec, scopeMode)
      const includeText = args.includeText !== false
      const maxChars = Number.isInteger(args.maxChars) && args.maxChars > 0 ? args.maxChars : 24000
      const truncated = current.prompt.length > maxChars
      const body = includeText
        ? (truncated ? `${current.prompt.slice(0, maxChars)}\n…（截断，全文 ${current.prompt.length} 字符）` : current.prompt)
        : ''
      const summary = [
        `作用域 ${scopeMode}；${current.sections.length} 段，共 ${current.prompt.length} 字符。`,
        '',
        '分段清单（按顺序）：',
        ...current.sections.map((section, index) => `${index + 1}. ${section.name}（${section.chars} 字符）`),
        current.runtimeContext === '' ? '' : `\n运行期上下文快照（${current.runtimeContext.length} 字符，不进缓存前缀）：\n${clip(current.runtimeContext, 400)}`,
        includeText ? `\n完整提示词：\n\`\`\`text\n${body}\n\`\`\`` : '',
      ].filter(line => line !== '').join('\n')
      return {
        summary,
        sections: current.sections,
        chars: current.prompt.length,
        ...includeText ? { prompt: body } : {},
      }
    },
  }
}
