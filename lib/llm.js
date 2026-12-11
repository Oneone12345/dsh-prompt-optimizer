/**
 * 模型调用与并发池。
 *
 * 只用 `ctx.llm.stream()`：这是 DSH 里调用模型的唯一受支持路径。消息用
 * 官方允许的「仅请求输入」形态（`{ role: 'user', content: [{ type: 'text' }] }`，
 * 没有 id/source），因此不需要 import 任何 `@deepseek-ai/*`。
 */

/** 调用预算：超过 `maxCalls` 就抛 `BUDGET`，由上层决定是收敛还是失败。 */
export class Budget {
  /**
   * @param {number} maxCalls - 允许的模型调用次数。
   */
  constructor(maxCalls) {
    this.maxCalls = maxCalls
    this.calls = 0
    this.inputTokens = 0
    this.outputTokens = 0
  }

  /** 扣一次调用额度；用尽时抛错。 */
  take() {
    if (this.calls >= this.maxCalls) {
      const error = new Error(`已用尽模型调用预算（${this.maxCalls} 次）`)
      error.code = 'BUDGET'
      throw error
    }
    this.calls += 1
  }

  /** 预算是否还有余量。 */
  get exhausted() {
    return this.calls >= this.maxCalls
  }
}

/** 把 finish 分片里的失败翻成可读异常。 */
function failureError(failure, label) {
  const detail = failure && typeof failure === 'object'
    ? (failure.message ?? failure.code ?? JSON.stringify(failure))
    : String(failure)
  const error = new Error(`${label}失败：${detail}`)
  error.code = (failure && failure.code) || 'LLM_FAILURE'
  return error
}

/**
 * 发起一次纯文本补全，返回补全出的文本。
 *
 * @param {object} ctx - Cordis 上下文。
 * @param {object} options - 调用参数。
 * @param {string} options.provider - 提供方路由。
 * @param {string} options.model - 模型名。
 * @param {string} [options.system] - 系统提示词。
 * @param {string} options.user - 用户输入。
 * @param {number} [options.maxTokens] - 输出上限。
 * @param {number} [options.temperature] - 采样温度。
 * @param {AbortSignal} [options.signal] - 取消信号。
 * @param {Budget} [options.budget] - 调用预算。
 * @param {string} [options.label] - 出错时用于标识调用用途。
 * @returns {Promise<string>} 模型输出文本（已去掉首尾空白）。
 */
export async function callText(ctx, options) {
  // Cordis 的 inject 规则：未声明 inject 的上下文直接读 `ctx.llm` 会抛
  // "cannot get property … without inject"。`ctx.get()` 是官方提供的免 inject 读法，
  // 返回 undefined 表示服务未挂载。两条路径都保留，便于用普通对象做离线测试。
  const llm = typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm
  if (!llm || typeof llm.stream !== 'function') {
    throw new Error('llm 服务未挂载：DSH 组合里需要 @deepseek-ai/dsh-llm 与至少一个提供方适配器')
  }
  const {
    provider, model, system, user, maxTokens, temperature, signal, budget,
    label = '模型调用',
  } = options
  budget?.take()

  const request = {
    provider,
    model,
    messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
    ...system === undefined ? {} : { system },
    ...maxTokens === undefined ? {} : { maxTokens },
    ...temperature === undefined ? {} : { temperature },
    ...signal === undefined ? {} : { signal },
  }

  let text = ''
  for await (const chunk of llm.stream(request)) {
    switch (chunk.type) {
      case 'text-delta':
        text += chunk.text
        break
      case 'usage':
        if (budget) {
          budget.inputTokens += chunk.usage.inputTokens ?? 0
          budget.outputTokens += chunk.usage.outputTokens ?? 0
        }
        break
      case 'finish': {
        const reason = chunk.reason
        if (reason.kind === 'error' || reason.kind === 'aborted') {
          throw failureError(reason.failure, label)
        }
        break
      }
      default:
        break
    }
  }
  return text.trim()
}

/**
 * 有界并发地映射一组任务，结果顺序与输入一致。
 *
 * @template T, R
 * @param {readonly T[]} items - 输入。
 * @param {number} limit - 并发上限。
 * @param {(item: T, index: number) => Promise<R>} fn - 任务。
 * @returns {Promise<R[]>} 结果数组。
 */
export async function mapPool(items, limit, fn) {
  const results = new Array(items.length)
  let cursor = 0
  const width = Math.max(1, Math.min(limit, items.length))
  const workers = Array.from({ length: width }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await fn(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

/** 去掉模型偶尔加上的 markdown 代码围栏。 */
export function stripFence(text) {
  const trimmed = text.trim()
  const fenced = /^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n?```$/.exec(trimmed)
  return fenced ? fenced[1].trim() : trimmed
}
