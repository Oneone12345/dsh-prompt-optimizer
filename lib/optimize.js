/**
 * 迭代闭环：候选生成 → 评测 → 选优 → 把失分点当下一轮反馈。
 *
 * 关键点（决定了它是不是玩具）：
 *   1. 每一轮的重写请求都带着**上一轮的实际失分理由**，不是凭空换个说法；
 *   2. 每轮 N 个方向不同的候选，避免一次改写就把搜索锁死在一个局部；
 *   3. 分数含长度惩罚，否则优化器会用堆字换分；
 *   4. 全程受调用预算保护，预算耗尽就收敛，报告里写明「提前停止」。
 */
import { callText, lowestReasoningEffort, stripFence, mapPool } from './llm.js'
import { evaluatePrompt, normalizeCase } from './bench.js'
import { missingPlaceholders, renderPlaceholders } from './placeholders.js'

/** 每轮的变异方向，轮换使用，保证候选之间有真实差异。 */
const HINTS = [
  '直接修正上一轮失分最严重的几处问题，其余保持原样',
  '重组结构：按「目标 → 输入 → 输出契约 → 约束与边界条件」重排，让模型按顺序读到',
  '补充失败模式：把上一轮的典型错误写成明确的反例或禁止项',
  '压缩冗余：删掉不影响判定的客套与重复表述，只留下必要指令',
  '把模糊的形容词换成可判定的规则（数量、格式、单位、判定边界）',
  '补齐输出格式契约：让结果稳定可解析，减少格式相关的失分',
]

/** 生成候选时使用的系统提示词。 */
const REWRITER_SYSTEM = [
  '你是提示词工程师。你的任务是改写一条系统提示词，让目标模型在给定评测集上得分更高。',
  '你只输出改写后的提示词正文：不要解释、不要前后缀、不要用代码块包裹。',
].join('\n')

/** 把最优版本的失分点整理成给改写模型的反馈。 */
function buildFeedback(best, limit = 4) {
  const failing = [...best.eval.perCase]
    .sort((a, b) => a.score - b.score)
    .slice(0, limit)
  if (failing.length === 0) return '（评测集为空，没有失分样本）'
  return failing
    .map(item => [
      `- 用例 ${item.index + 1}：${item.score.toFixed(1)} 分`,
      `  输入：${String(item.input).replace(/\s+/g, ' ').slice(0, 200)}`,
      `  当前输出：${item.output === '' ? '（空输出）' : String(item.output).replace(/\s+/g, ' ').slice(0, 240)}`,
      `  失分理由：${item.reason === '' ? '（判定未给理由）' : item.reason}`,
    ].join('\n'))
    .join('\n')
}

/** 组装一次候选重写请求的用户输入。 */
function buildRewriteUser({ task, best, feedback, hint }) {
  return [
    `【目标任务】\n${task}`,
    `【当前最优提示词（${best.eval.score.toFixed(2)} / 10 分，${best.eval.chars} 字符）】\n${best.prompt}`,
    `【它在评测集上的失分样本】\n${feedback}`,
    [
      '【本轮要求】',
      `1. 变异方向：${hint}。`,
      '2. 保持任务的原始意图与输出契约不变，不要引入与任务无关的内容。',
      '3. 原样保留所有 `{{变量}}` 占位符。',
      '4. 针对上面列出的失分样本做具体修改，不要只换措辞。',
      '5. 篇幅克制：除非新增约束确实必要，否则不要变长。',
      '6. 只输出提示词正文。',
    ].join('\n'),
  ].join('\n\n')
}

/**
 * 跑一轮迭代优化。
 *
 * @param {object} ctx - Cordis 上下文。
 * @param {object} options - 参数。
 * @param {string} options.task - 任务说明。
 * @param {string} options.initialPrompt - 初始（基线）提示词。
 * @param {Array<object>} options.cases - 评测集。
 * @param {object} options.config - 规范化后的配置。
 * @param {import('./llm.js').Budget} options.budget - 调用预算。
 * @param {AbortSignal} [options.signal] - 取消信号。
 * @returns {Promise<{initial: object, best: object, rounds: Array<object>, notes: string[]}>} 优化结果。
 */
export async function optimizePrompt(ctx, { task, initialPrompt, cases, config, budget, signal }) {
  const notes = []
  const initial = {
    prompt: initialPrompt,
    hint: '基线',
    eval: await evaluatePrompt(ctx, { prompt: initialPrompt, cases, task, config, budget, signal }),
  }
  let best = initial
  const rounds = []
  const rewriterEffort = await lowestReasoningEffort(ctx, config.provider, config.model)

  /** 一轮：生成候选 → 逐候选评测 → 选出本轮最佳，必要时改写 best。 */
  const runRound = async (roundNo) => {
    const feedback = buildFeedback(best)
    const hints = Array.from(
      { length: config.candidates },
      (_, index) => HINTS[(roundNo - 1 + index) % HINTS.length],
    )

    const generated = await mapPool(hints, config.concurrency, async (hint) => {
      try {
        const raw = await callText(ctx, {
          provider: config.provider,
          model: config.model,
          system: REWRITER_SYSTEM,
          user: buildRewriteUser({ task, best, feedback, hint }),
          maxTokens: config.maxTokens,
          temperature: config.temperature,
          reasoningEffort: rewriterEffort,
          signal,
          budget,
          label: '候选改写调用',
        })
        const prompt = stripFence(raw)
        if (prompt.length < 8) throw new Error('改写结果过短，丢弃')
        if (prompt === best.prompt) throw new Error('改写结果与当前最优相同，丢弃')
        // 占位符被写丢的候选一律不采纳：它会在渲染期才炸，而不是在评测里失分。
        const lost = missingPlaceholders(best.prompt, prompt)
        if (lost.length > 0) throw new Error(`丢弃了占位符 ${renderPlaceholders(lost)}，丢弃`)
        return { hint, prompt }
      } catch (error) {
        if (error?.code === 'BUDGET' || signal?.aborted) throw error
        notes.push(`R${roundNo} 丢弃一个候选：${error?.message ?? String(error)}`)
        return undefined
      }
    })

    const usable = generated.filter(item => item !== undefined)
    if (usable.length === 0) {
      notes.push(`第 ${roundNo} 轮没有产出可用候选，停止迭代。`)
      return undefined
    }

    const scored = await mapPool(usable, Math.min(config.concurrency, 2), async (candidate) => {
      const evaluated = await evaluatePrompt(ctx, {
        prompt: candidate.prompt, cases, task, config, budget, signal,
      })
      return { ...candidate, eval: evaluated }
    })

    let bestIndex = 0
    for (let index = 1; index < scored.length; index += 1) {
      if (scored[index].eval.score > scored[bestIndex].eval.score) bestIndex = index
    }
    const roundBest = scored[bestIndex]
    const adopted = roundBest.eval.score > best.eval.score + 1e-9
    if (adopted) best = roundBest
    return {
      round: roundNo,
      candidates: scored,
      bestIndex,
      adopted,
      bestSoFar: best.eval.score,
    }
  }

  for (let roundNo = 1; roundNo <= config.rounds; roundNo += 1) {
    if (budget.exhausted) {
      notes.push(`第 ${roundNo} 轮开始前预算已用尽，提前收敛。`)
      break
    }
    try {
      const record = await runRound(roundNo)
      if (record === undefined) break
      rounds.push(record)
    } catch (error) {
      if (error?.code === 'BUDGET') {
        notes.push(`第 ${roundNo} 轮中途预算用尽，保留此前最优结果。`)
        break
      }
      throw error
    }
  }

  return { initial, best, rounds, notes }
}

/** 把工具入参里的用例整理成内部结构（丢掉空输入）。 */
export function prepareCases(rawCases, rawFileCases) {
  return [...(rawCases ?? []), ...(rawFileCases ?? [])]
    .map(normalizeCase)
    .filter(item => item.input.trim() !== '')
}
