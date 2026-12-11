/**
 * 评测：把一条候选提示词放到评测集上跑一遍，逐例打分并汇总。
 *
 * 打分有两类：
 *   - 规则打分（`exact` / `contains` / `regex`）——有唯一正确答案时用它，
 *     便宜、稳定、可复现；
 *   - 判定模型（`llm`）——没有唯一答案时用它，按 rubric 打 0–10 分并给理由。
 *
 * 分数为 0–10 平均分，再扣掉长度惩罚（每 1000 字符扣 `lengthPenalty` 分）。
 * 长度是字符数，是 token 的粗代理——目的是不让优化器靠堆字刷分。
 */
import fs from 'node:fs/promises'
import { callText, lowestReasoningEffort, mapPool } from './llm.js'

/** 归一化文本：统一换行、压平空白、去首尾。 */
export function normalizeText(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\t ]+/g, ' ')
    .trim()
}

/** 判定模型使用的系统提示词。 */
const JUDGE_SYSTEM = [
  '你是一个严格、稳定、不留情面的评测员。你只根据给定的任务说明与评分标准打分，不揣测模型意图，不因措辞好看而加分。',
  '你只输出一个 JSON 对象，不要输出任何其他文字，也不要用代码块包裹。',
].join('\n')

/** 组装判定提示词。 */
function buildJudgeUser({ task, rubric, input, expect, output }) {
  const lines = [
    `【任务说明】\n${task}`,
    rubric !== undefined && rubric !== '' ? `【评分标准】\n${rubric}` : '',
    `【用户输入】\n${input}`,
    expect !== undefined && expect !== '' ? `【参考期望输出】\n${expect}` : '',
    `【被评测模型的输出】\n${output === '' ? '（空输出）' : output}`,
    [
      '【评分要求】',
      '0–10 分。10 = 完全满足任务说明与评分标准；7–9 = 可用但有小缺陷；4–6 = 部分满足；1–3 = 基本跑偏；0 = 完全错误或空输出。',
      '只输出形如 {"score": 8.5, "reason": "不超过 60 字的理由"} 的 JSON。',
    ].join('\n'),
  ]
  return lines.filter(line => line !== '').join('\n\n')
}

/** 从模型输出里抠出 JSON，失败则退化到正则取 score。 */
export function parseJudge(text) {
  const cleaned = text.replace(/^```[a-zA-Z0-9_-]*\n?|```$/g, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(cleaned.slice(start, end + 1))
      const score = Number(parsed.score)
      if (Number.isFinite(score)) {
        return {
          score: Math.max(0, Math.min(10, score)),
          reason: typeof parsed.reason === 'string' ? parsed.reason.trim() : '',
        }
      }
    } catch {
      // 落到正则兜底。
    }
  }
  const matched = /"score"\s*:\s*(-?[0-9]+(?:\.[0-9]+)?)/.exec(cleaned)
  if (matched) {
    const score = Number(matched[1])
    return { score: Math.max(0, Math.min(10, score)), reason: '' }
  }
  return { score: 0, reason: `判定输出无法解析：${cleaned.slice(0, 80)}` }
}

/** 规则打分。 */
function gradeByRule(grader, output, expect, caseOptions) {
  const actual = normalizeText(output)
  const target = normalizeText(expect)
  const caseInsensitive = caseOptions.caseInsensitive !== false
  const a = caseInsensitive ? actual.toLowerCase() : actual
  const t = caseInsensitive ? target.toLowerCase() : target
  if (grader === 'exact') {
    return a === t
      ? { score: 10, reason: '与期望完全一致' }
      : { score: 0, reason: '与期望不一致' }
  }
  if (grader === 'regex') {
    let re
    try {
      re = new RegExp(expect, caseInsensitive ? 'i' : '')
    } catch (error) {
      return { score: 0, reason: `正则无效：${error.message}` }
    }
    return re.test(actual)
      ? { score: 10, reason: '命中正则' }
      : { score: 0, reason: '未命中正则' }
  }
  // contains
  return a.includes(t)
    ? { score: 10, reason: '包含期望内容' }
    : { score: 0, reason: `缺少期望内容：${target.slice(0, 40)}` }
}

/** 逐例判定：决定用规则还是判定模型。 */
async function gradeCase(ctx, { caseItem, output, task, config, budget, signal, judgeEffort }) {
  const declared = typeof caseItem.grader === 'string' ? caseItem.grader : undefined
  const grader = declared ?? (caseItem.expect !== undefined && caseItem.expect !== null && caseItem.expect !== ''
    ? 'contains'
    : 'llm')
  if (grader !== 'llm') {
    return gradeByRule(grader, output, caseItem.expect ?? '', caseItem)
  }
  const judged = await callText(ctx, {
    provider: config.judgeProvider,
    model: config.judgeModel,
    system: JUDGE_SYSTEM,
    user: buildJudgeUser({
      task,
      rubric: caseItem.rubric,
      input: caseItem.input,
      expect: caseItem.expect,
      output,
    }),
    maxTokens: 220,
    temperature: 0,
    reasoningEffort: judgeEffort,
    signal,
    budget,
    label: '判定模型调用',
  })
  return parseJudge(judged)
}

/**
 * 把逐例得分折算成总分。
 *
 * 总分 = 平均分 − 长度惩罚；质量优先模式（`unlimitedTokens`）下惩罚项为 0。
 * 抽成纯函数是因为这条公式既出现在报告里、又出现在选优判断里，两处必须同一份实现。
 *
 * @param {ReadonlyArray<{score: number}>} perCase - 逐例结果。
 * @param {number} chars - 提示词字符数。
 * @param {{lengthPenalty: number, unlimitedTokens?: boolean}} config - 评分口径。
 * @returns {{score: number, rawScore: number, penalty: number}} 总分、平均分、实际扣除的惩罚。
 */
export function scoreOf(perCase, chars, config) {
  const rawScore = perCase.length === 0
    ? 0
    : perCase.reduce((sum, item) => sum + item.score, 0) / perCase.length
  const penalty = (config.unlimitedTokens === true ? 0 : config.lengthPenalty) * (chars / 1000)
  return {
    score: Math.max(0, rawScore - penalty),
    rawScore,
    penalty,
  }
}

/**
 * 评测一条提示词。
 *
 * @param {object} ctx - Cordis 上下文。
 * @param {object} options - 评测参数。
 * @param {string} options.prompt - 候选提示词（作为 system）。
 * @param {Array<object>} options.cases - 评测集。
 * @param {string} options.task - 任务说明。
 * @param {object} options.config - 规范化后的配置。
 * @param {import('./llm.js').Budget} options.budget - 调用预算。
 * @param {AbortSignal} [options.signal] - 取消信号。
 * @returns {Promise<{score: number, rawScore: number, penalty: number, chars: number, perCase: Array<object>}>} 评测结果。
 */
export async function evaluatePrompt(ctx, { prompt, cases, task, config, budget, signal }) {
  // 判定只需要给分数，不需要思考过程：用最低推理档位，省下的预算全给正文。
  const judgeEffort = await lowestReasoningEffort(ctx, config.judgeProvider, config.judgeModel)

  const perCase = await mapPool(cases, config.concurrency, async (caseItem, index) => {
    let output = ''
    let failure = ''
    let retried = false
    const ask = limit => callText(ctx, {
      provider: config.provider,
      model: config.model,
      system: prompt,
      user: caseItem.input,
      maxTokens: limit,
      temperature: 0,
      signal,
      budget,
      label: `第 ${index + 1} 例的模型调用`,
    })
    try {
      output = await ask(config.maxTokens)
    } catch (error) {
      if (error?.code === 'BUDGET') throw error
      // 目标模型输出被截断时给一次扩大预算的机会：截断意味着这一例没被测到，
      // 记成 0 分会把优化器引向错误方向。
      if (error?.code === 'OUTPUT_TRUNCATED' && config.maxTokens < 8192) {
        try {
          output = await ask(Math.min(8192, config.maxTokens * 2))
          retried = true
        } catch (retryError) {
          if (retryError?.code === 'BUDGET') throw retryError
          failure = retryError?.message ?? String(retryError)
        }
      } else {
        failure = error?.message ?? String(error)
      }
    }
    if (failure !== '') {
      return { index, input: caseItem.input, output: '', score: 0, reason: `调用失败：${failure}` }
    }
    const { score, reason } = await gradeCase(ctx, {
      caseItem, output, task, config, budget, signal, judgeEffort,
    })
    return { index, input: caseItem.input, output, score, reason, ...retried ? { retried } : {} }
  })

  const chars = prompt.length
  const { score, rawScore, penalty } = scoreOf(perCase, chars, config)
  return { score, rawScore, penalty, chars, perCase }
}

/** 评测集规范化：接受字符串或对象，补上默认字段。 */
export function normalizeCase(entry, index) {
  if (typeof entry === 'string') return { input: entry, index }
  if (entry !== null && typeof entry === 'object') {
    return {
      ...entry,
      input: String(entry.input ?? entry.prompt ?? ''),
      index,
    }
  }
  return { input: '', index }
}

/** 从 JSON / JSONL 文件读评测集。 */
export async function loadCasesFile(file) {
  const raw = await fs.readFile(file, 'utf8')
  const trimmed = raw.trim()
  if (trimmed === '') throw new Error(`评测集文件为空：${file}`)
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed)
    if (!Array.isArray(parsed)) throw new Error(`评测集文件应为数组：${file}`)
    return parsed
  }
  return trimmed
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== '')
    .map(line => JSON.parse(line))
}
