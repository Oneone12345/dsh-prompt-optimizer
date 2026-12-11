/**
 * 单次改写：把输入框里的草稿改写成更可执行的指令。
 *
 * 与 `lib/optimize.js` 的迭代闭环是两条路径，刻意不共用：
 *   - 闭环需要评测集，用「候选 → 打分 → 批评 → 重写」搜一个 prompt；
 *   - 输入框里只有一段草稿、没有标准答案，跑闭环等于拿 0 条用例空转。
 * 所以按钮走这里：一次调用、带用户的改写指令、原子返回。
 *
 * 「质量优先」只改两处，且必须同时改，否则指令与预算会互相打脸：
 *   ① 系统提示尾部追加成本取向段（省字 / 展开）；
 *   ② 输出上限随之抬高，否则「该展开就展开」被 maxTokens 卡断在半句话上。
 */
import { callText, lowestReasoningEffort } from './llm.js'
import { missingPlaceholders, renderPlaceholders } from './placeholders.js'

/** 草稿长度上限：超过就拒绝，避免一次点击烧掉一整本书。 */
export const DRAFT_LIMIT = 20000

/** 紧凑模式：目标是「更清楚」，不是「更长」。 */
const COMPACT_APPENDIX = [
  '【篇幅】保持紧凑：改写结果不要明显长于原文（目标不超过原文的 1.6 倍）。',
  '不要为了显得完整而补背景、补例子、补免责声明；只补会让执行者做错的那部分信息。',
].join('\n')

/** 质量优先模式：不计 token，只求可用。 */
const QUALITY_APPENDIX = [
  '【篇幅】不计 token 消耗，只求质量：该展开就展开，该举例就举例，该把边界条件逐条列全就列全。',
  '不要为了省字牺牲可执行性；宁可长，也不要让执行者需要猜。',
].join('\n')

/**
 * 组装本次改写的系统提示词。
 * @param {string} rewritePrompt - 用户可编辑的改写指令。
 * @param {boolean} unlimitedTokens - 是否质量优先。
 * @returns {string} 完整系统提示词。
 */
export function composeRewriteSystem(rewritePrompt, unlimitedTokens) {
  return `${rewritePrompt}\n\n${unlimitedTokens ? QUALITY_APPENDIX : COMPACT_APPENDIX}`
}

/**
 * 本次改写的输出上限。
 *
 * 紧凑模式下按原文长度给预算（2 倍 + 200 余量，夹在 300–4096）：原文很短时
 * 不会被压缩到写不完一句完整约束，原文很长时也不会放任它翻三倍。
 * @param {number} sourceChars - 原文长度。
 * @param {boolean} unlimitedTokens - 是否质量优先。
 * @returns {number} maxTokens。
 */
export function outputBudget(sourceChars, unlimitedTokens) {
  // 下限 800：推理档位哪怕已经降到最低，也要留够把约束写完的空间。
  if (unlimitedTokens) return 8192
  return Math.max(800, Math.min(4096, Math.round(sourceChars * 2 + 200)))
}

/**
 * 给空输出补上「草稿未被修改」这一句。
 *
 * `callText` 的错误码是通用的（判定、种子生成也用它），而这里的调用方是输入框：
 * 用户唯一关心的是草稿动没动。所以在本层把语义补全，错误码保持不变。
 * @param {Error} error - `callText` 抛出的空输出错误。
 * @returns {Error} 带用户可读说明的新错误。
 */
function emptyWithContext(error) {
  const wrapped = new Error(`${error.message}；草稿未被修改`)
  wrapped.code = error.code ?? 'EMPTY_RESULT'
  wrapped.detail = error.detail
  return wrapped
}

/**
 * 执行一次改写。
 *
 * 模型把 `{{变量}}` 写丢时先补救一次（显式列出必须保留的占位符，温度 0），
 * 仍丢就报 `PLACEHOLDER_LOST` —— 静默替换会得到一个渲染时才炸的提示词，
 * 那比当场失败糟糕得多。
 *
 * @param {object} ctx - Cordis 上下文（需要 `ctx.llm`）。
 * @param {object} options - 参数。
 * @param {string} options.text - 草稿原文。
 * @param {string} options.rewritePrompt - 改写指令（调用方传入快照，不在此处读全局配置）。
 * @param {boolean} options.unlimitedTokens - 是否质量优先。
 * @param {string} options.provider - 提供方路由。
 * @param {string} options.model - 模型名。
 * @param {AbortSignal} [options.signal] - 取消信号。
 * @returns {Promise<{text: string, ms: number, model: string, provider: string, sourceChars: number, resultChars: number, maxTokens: number, calls: number, repaired: boolean}>} 改写结果。
 */
export async function rewriteDraft(ctx, { text, rewritePrompt, unlimitedTokens, provider, model, signal }) {
  const source = String(text ?? '')
  if (source.trim() === '') {
    const error = new Error('草稿为空，没有需要改写的内容')
    error.code = 'EMPTY_TEXT'
    throw error
  }
  if (source.length > DRAFT_LIMIT) {
    const error = new Error(`草稿 ${source.length} 字符，超过上限 ${DRAFT_LIMIT}；请先分段`)
    error.code = 'TEXT_TOO_LONG'
    throw error
  }

  const budget = outputBudget(source.length, unlimitedTokens)
  const system = composeRewriteSystem(rewritePrompt, unlimitedTokens)
  // 改写要的是正文，不是思考过程：取模型可用的最低推理档位，
  // 否则 maxTokens 会被推理吃光，text-delta 一个不来。
  const reasoningEffort = await lowestReasoningEffort(ctx, provider, model)
  const started = Date.now()
  let calls = 0

  const ask = async (extra, temperature, label, limit) => {
    calls += 1
    return callText(ctx, {
      provider,
      model,
      system: extra === undefined ? system : `${system}\n\n${extra}`,
      user: source,
      maxTokens: limit,
      temperature,
      reasoningEffort,
      signal,
      label,
    })
  }

  let repaired = false
  let retried = false
  let result
  try {
    result = await ask(undefined, 0.3, '输入框改写', budget)
  } catch (error) {
    // 预算被推理吃光属于可恢复：翻倍重试一次，让用户不必自己理解 maxTokens。
    if (error.code !== 'OUTPUT_TRUNCATED' && error.code !== 'REASONING_ONLY') {
      throw emptyWithContext(error)
    }
    retried = true
    try {
      result = await ask(undefined, 0.3, '输入框改写（扩大预算重试）', Math.min(8192, budget * 2))
    } catch (retryError) {
      throw emptyWithContext(retryError)
    }
  }
  const lost = missingPlaceholders(source, result)
  if (lost.length > 0) {
    repaired = true
    result = await ask(
      `【必须保留的占位符】${renderPlaceholders(lost)} —— 改写后这些占位符必须原样出现在结果里，位置可调整，写法不可改。`,
      0,
      '输入框改写（占位符补救）',
      Math.min(8192, budget * 2),
    )
    const stillLost = missingPlaceholders(source, result)
    if (stillLost.length > 0) {
      const error = new Error(`改写丢掉了占位符 ${renderPlaceholders(stillLost)}，草稿未被修改`)
      error.code = 'PLACEHOLDER_LOST'
      throw error
    }
  }

  return {
    text: result,
    ms: Date.now() - started,
    provider,
    model,
    sourceChars: source.length,
    resultChars: result.length,
    maxTokens: budget,
    calls,
    repaired,
    retried,
  }
}
