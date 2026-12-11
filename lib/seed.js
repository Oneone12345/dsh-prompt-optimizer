/**
 * 种子生成：任务描述（+ 真实改写对照）→ 一份能直接用的提示词 + 一组能判定好坏的用例。
 *
 * 为什么要有这一步：迭代闭环必须有一个**可被评测**的起点。凭空手写的 prompt
 * 往往跑不起来闭环（要么用例是照着 prompt 编的，要么没有判据），而这一步把
 * 「任务 → prompt + 用例」一次性产出，闭环才有东西可搜。
 *
 * 输出的 prompt 只是**种子**，不是结论：它进 `optimizePrompt` 当基线，由评测
 * 决定要不要改。这样「生成」与「验证」职责分开，种子写得平庸也不会污染最终结果。
 */
import { callText, lowestReasoningEffort } from './llm.js'
import { normalizeCase } from './bench.js'

/** 种子生成器使用的系统提示词（骨架固定，材料由 buildSeedUser 注入）。 */
export const SEED_SYSTEM = [
  '你是提示词工程师。你要把一段任务描述（以及用户给出的真实改写对照）变成一份可以直接作为 system 使用的提示词，并给出能判定它好坏的评测用例。',
  '你只输出一个 JSON 对象，不要输出任何其他文字，也不要用代码块包裹。',
].join('\n')

/** 修复调用：模型没吐合法 JSON 时的第二次尝试，只修格式不改内容。 */
export const SEED_REPAIR_SYSTEM = [
  '你只修复 JSON 格式。保留原输出的内容与措辞，不要新增或删减实质信息。',
  '只输出一个合法的 JSON 对象，不要解释、不要代码块。',
].join('\n')

/** 输出契约（写进用户消息，让模型照抄字段名）。 */
const OUTPUT_CONTRACT = [
  '输出形如：',
  '{',
  '  "prompt": "完整提示词正文，可直接作为 system 使用",',
  '  "cases": [',
  '    { "input": "一条真实用户输入", "expect": "可选：唯一正确答案", "rubric": "没有唯一答案时的判定标准" }',
  '  ]',
  '}',
].join('\n')

/** 单条对照的最大字符数：够表达改法，又不至于把种子请求撑爆。 */
const PAIR_FIELD_LIMIT = 800
/** 任务描述的最大字符数。 */
const TASK_LIMIT = 4000
/** 最多采纳的对照条数。 */
const PAIR_LIMIT = 12

/** 截断到指定长度。 */
function clip(value, limit) {
  const text = String(value ?? '').trim()
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/**
 * 规范化一对「原稿 → 改后」。
 * @param {unknown} entry - 工具入参里的一条。
 * @param {number} index - 序号，用于诊断。
 * @returns {{draft: string, improved: string, why: string} | undefined} 规范化后的对照；`draft` 为空则丢弃。
 */
export function normalizePair(entry, index) {
  if (typeof entry === 'string') {
    const draft = entry.trim()
    return draft === '' ? undefined : { draft: clip(draft, PAIR_FIELD_LIMIT), improved: '', why: '' }
  }
  if (entry === null || typeof entry !== 'object') return undefined
  const draft = clip(entry.draft ?? entry.original ?? entry.before ?? '', PAIR_FIELD_LIMIT)
  if (draft === '') return undefined
  return {
    draft,
    improved: clip(entry.improved ?? entry.after ?? entry.good ?? '', PAIR_FIELD_LIMIT),
    why: clip(entry.why ?? entry.reason ?? '', PAIR_FIELD_LIMIT),
  }
}

/** 渲染一组对照。 */
function renderPairs(pairs) {
  if (pairs.length === 0) return '（无。用户没给对照，请只按任务描述归纳规则。）'
  return pairs
    .map((pair, index) => [
      `对照 ${index + 1}`,
      `  原稿：${pair.draft}`,
      pair.improved === '' ? '  改后：（用户没写改法，只视为「这条不合格」的反面样本）' : `  改后：${pair.improved}`,
      pair.why === '' ? '' : `  改动原因：${pair.why}`,
    ].filter(line => line !== '').join('\n'))
    .join('\n\n')
}

/**
 * 组装一次种子生成的用户输入。
 * @param {object} options - 参数。
 * @param {string} options.task - 任务描述。
 * @param {Array<{draft: string, improved: string, why: string}>} options.pairs - 真实对照。
 * @param {string} [options.style] - 额外风格要求。
 * @param {number} options.caseCount - 期望用例数。
 * @returns {string} 完整的用户消息。
 */
export function buildSeedUser({ task, pairs, style, caseCount }) {
  return [
    `【任务】\n${task}`,
    `【真实改写对照】\n${renderPairs(pairs)}`,
    style !== undefined && style.trim() !== '' ? `【额外风格要求】\n${style.trim()}` : '',
    [
      '【产出要求】',
      '1. prompt 按「目标 → 输入 → 输出契约 → 边界条件」组织；每条约束都要能被一条用例判真假，不要写「更清晰、更专业、更精准」这类空话。',
      pairs.length > 0
        ? '2. 规则从上面的对照里归纳：用户在改什么、为什么改。不要另起一套理论。'
        : '2. 材料只有任务描述，请从任务里推断出可判定的约束，不要编造任务未提及的要求。',
      `3. cases 给 ${caseCount} 条：输入要像真实用户会打出来的话；有唯一答案用 expect，没有用 rubric；至少覆盖一个边界情况（空输入、超长、歧义或拒绝场景）。`,
      '4. 不要输出 prompt 的说明文字、不要复述任务，字段只有 prompt 与 cases。',
    ].join('\n'),
    OUTPUT_CONTRACT,
  ].filter(section => section !== '').join('\n\n')
}

/** 种子解析失败。 */
export class SeedParseError extends Error {
  /**
   * @param {string} message - 可读原因。
   * @param {string} [snippet] - 原始输出片段，便于排查。
   */
  constructor(message, snippet) {
    super(message)
    this.name = 'SeedParseError'
    this.code = 'SEED_PARSE'
    this.snippet = snippet
  }
}

/**
 * 从模型输出里解析 `{ prompt, cases }`。
 *
 * 只做结构解析与基本校验（非空、用例有输入），**不判断质量** —— 质量交给
 * 后续的评测闭环，否则这里会变成一个说不清的隐性判据。
 * @param {string} text - 模型输出。
 * @param {string} [task] - 任务描述，用于给缺 rubric 的用例补默认判据。
 * @returns {{prompt: string, cases: Array<object>}} 解析结果。
 * @throws {SeedParseError} 当输出不是合法 JSON 或缺少必要字段时。
 */
export function parseSeed(text, task) {
  const cleaned = String(text ?? '').replace(/^```[a-zA-Z0-9_-]*\n?|```$/g, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end <= start) {
    throw new SeedParseError('种子输出里找不到 JSON 对象', clip(cleaned, 200))
  }
  let parsed
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1))
  } catch (error) {
    throw new SeedParseError(`种子输出不是合法 JSON：${error.message}`, clip(cleaned, 200))
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SeedParseError('种子输出的 JSON 不是对象', clip(cleaned, 200))
  }
  const promptValue = parsed.prompt ?? parsed.system ?? parsed.text
  if (typeof promptValue !== 'string' || promptValue.trim() === '') {
    throw new SeedParseError('种子输出缺少非空的 prompt 字段', clip(cleaned, 200))
  }

  const rawCases = Array.isArray(parsed.cases) ? parsed.cases : []
  const seen = new Set()
  const cases = []
  for (const [index, entry] of rawCases.entries()) {
    const normalized = normalizeCase(entry, index)
    const input = normalized.input.trim()
    if (input === '') continue
    if (seen.has(input)) continue
    seen.add(input)

    const hasExpect = normalized.expect !== undefined && normalized.expect !== null && String(normalized.expect).trim() !== ''
    const hasRubric = typeof normalized.rubric === 'string' && normalized.rubric.trim() !== ''
    // 原样保留模型给的 grader / caseInsensitive 等可选字段，只把 input 归一化。
    const item = { ...normalized, input }
    delete item.index
    if (hasExpect) item.expect = String(normalized.expect)
    if (hasRubric) item.rubric = normalized.rubric.trim()
    // 既没 expect 也没 rubric 的用例无法判定，用任务描述兜一条最小判据。
    else if (!hasExpect) item.rubric = `满足任务说明：${clip(task ?? '按任务要求正确完成', 160)}`
    cases.push(item)
  }

  return { prompt: promptValue.trim(), cases }
}

/**
 * 生成种子。
 *
 * 一次调用拿到 prompt + cases；解析失败时做一次「只修格式」的修复调用。
 * 修复也只给一次机会 —— 再多就是拿预算掩盖模型没按格式输出的事实。
 *
 * @param {object} ctx - Cordis 上下文（需要 `ctx.llm`）。
 * @param {object} options - 参数。
 * @param {string} options.task - 任务描述。
 * @param {Array<object>} options.pairs - 已规范化的对照。
 * @param {string} [options.style] - 额外风格要求。
 * @param {number} options.caseCount - 期望用例数。
 * @param {object} options.config - 规范化后的配置。
 * @param {import('./llm.js').Budget} options.budget - 调用预算。
 * @param {AbortSignal} [options.signal] - 取消信号。
 * @returns {Promise<{prompt: string, cases: Array<object>, repaired: boolean, calls: number}>} 种子。
 * @throws {SeedParseError} 两次都没拿到合法结构时。
 */
export async function generateSeed(ctx, { task, pairs, style, caseCount, config, budget, signal }) {
  const reasoningEffort = await lowestReasoningEffort(ctx, config.provider, config.model)
  const ask = (system, user, label, temperature) => callText(ctx, {
    provider: config.provider,
    model: config.model,
    system,
    user,
    maxTokens: 3072,
    temperature,
    reasoningEffort,
    signal,
    budget,
    label,
  })

  const raw = await ask(
    SEED_SYSTEM,
    buildSeedUser({ task, pairs, style, caseCount }),
    '种子生成调用',
    0.4,
  )

  try {
    const parsed = parseSeed(raw, task)
    return { ...parsed, repaired: false, calls: 1 }
  } catch (firstError) {
    // 只在「结构问题」上修复；预算/取消这类错误直接上抛，不浪费一次调用。
    if (firstError?.code !== 'SEED_PARSE') throw firstError
    const repaired = await ask(
      SEED_REPAIR_SYSTEM,
      `下面这段输出不是合法 JSON，或缺少 prompt / cases 字段。请保留原有内容，只修复格式与字段。\n\n---\n${clip(raw, 6000)}\n---`,
      '种子修复调用',
      0,
    )
    try {
      const parsed = parseSeed(repaired, task)
      return { ...parsed, repaired: true, calls: 2 }
    } catch (secondError) {
      throw new SeedParseError(
        `两次都没拿到可用的种子结构：${secondError.message}`,
        secondError.snippet ?? firstError.snippet,
      )
    }
  }
}

export { TASK_LIMIT, PAIR_LIMIT, PAIR_FIELD_LIMIT }
