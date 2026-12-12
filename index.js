/**
 * dsh-prompt-optimizer —— DSH 提示词优化插件（Host 半身）。
 *
 * 挂四个工具：
 *   - `prompt_current`  读当前组装好的系统提示词（分段 + 全文）；
 *   - `prompt_seed`     任务描述（+ 真实改写对照）→ 种子提示词 + 评测用例，可直连闭环；
 *   - `prompt_optimize` 在评测集上做「候选 → 打分 → 批评 → 重写」的多轮闭环；
 *   - `prompt_score`    只评测不改写，用于 A/B 与回归复核。
 *
 * 另注册三个浏览器端点，供 `client.js`（输入框按钮）使用：
 *   POST /dsh-prompt-optimizer/optimize   单次改写草稿
 *   GET  /dsh-prompt-optimizer/settings   读改写指令与质量优先开关
 *   PUT  /dsh-prompt-optimizer/settings   保存它们（写 $DSH_HOME/prompt-optimizer.json）
 *
 * 设计取舍：
 *   - 不 import 任何 `@deepseek-ai/*`。工具定义手写 JSON Schema，消息用官方允许的
 *     「仅请求输入」形态，模型调用只走 `ctx.llm.stream()`。少一条「解析不到 ⇒ apply
 *     抛错 ⇒ fiber FAILED」的路径，装到任何 0.2.x profile 上都能起来。
 *   - 声明 `inject: ['tools', 'llm']`：没有模型服务时四个工具全都不可用，
 *     与其半可用不如让 Cordis 等它。可选服务（`webServer`/`systemPrompt`）
 *     一律走 `ctx.get()` —— 未声明 inject 的上下文直接读服务会抛
 *     "cannot get property … without inject"。
 *   - 产物全部写到工作区的 `.dsh-prompt-optimizer/<时间戳>/`，不改用户的任何配置；
 *     报告里会写清楚「要怎么接进 DSH」，由人决定是否采纳。
 */
import { createCurrentTool, createOptimizeTool, createScoreTool, createSeedTool } from './lib/tools.js'
import { registerClientRoutes } from './lib/client-routes.js'
import { registerGenerationQualitySection, setGenerationQuality } from './lib/generation-quality.js'
import { resolveConfig } from './lib/config.js'

/** Cordis 诊断用的插件名。 */
export const name = 'prompt-optimizer'

/** 需要工具注册表与模型服务；两者缺一，四个工具都无法工作。 */
export const inject = ['tools', 'llm']

/** 优先用 `ctx.tools.register` 的返回值做 dispose，没有返回值时靠 fiber 作用域回收。 */
function registerTool(ctx, tool, logger) {
  try {
    const disposer = ctx.tools.register(tool)
    logger?.debug?.(`已注册工具 ${tool.name}`)
    return disposer
  } catch (error) {
    // 单个工具注册失败（例如同名冲突）不应该连累另外两个。
    logger?.warn?.(`工具 ${tool.name} 注册失败：${error?.message ?? error}`)
    return undefined
  }
}

/**
 * 插件入口。
 * @param {object} ctx - Cordis 上下文。
 * @param {object} config - `cordis.patch.yml` 里这一行的 config。
 */
export function apply(ctx, config) {
  const logger = typeof ctx.logger === 'function' ? ctx.logger('prompt-optimizer') : undefined
  const baseDir = process.cwd()

  // 生成质量模式的初值来自配置；界面切换后由设置端点更新同一份内存状态。
  setGenerationQuality(resolveConfig(config).generationQualityMode)
  const tools = [
    createCurrentTool(ctx),
    createSeedTool(ctx, config, baseDir),
    createOptimizeTool(ctx, config, baseDir),
    createScoreTool(ctx, config, baseDir),
  ]
  for (const tool of tools) registerTool(ctx, tool, logger)
  logger?.info?.('提示词优化工具已就绪：prompt_current / prompt_seed / prompt_optimize / prompt_score')

  // 浏览器半身（client.js）的输入框按钮走这三个端点，而不是发起一轮对话。
  // webServer 是可选能力：晚到就晚接，不阻塞 apply。
  ctx.inject(['webServer'], (child) => {
    child.effect(() => registerClientRoutes(child, ctx, config, baseDir))
  })

  // 「生成质量」开关通过系统提示词段生效：每轮组装时求值，关闭返回空串。
  // systemPrompt 同样是可选服务，缺失时该开关只保存在配置里，不影响其余功能。
  ctx.inject(['systemPrompt'], (child) => {
    child.effect(() => registerGenerationQualitySection(child.systemPrompt))
  })
}
