/**
 * 生成质量模式：让 agent 在正常回答时知道「输出预算不是限制，完整性优先」。
 *
 * 与 `unlimitedTokens`（改写提示词用）是两件事：
 *   - 那个改的是「把草稿改写成指令」这一步的指令与预算；
 *   - 这个改的是**模型自己在对话中生成内容**时的取向，通过系统提示词段实现。
 *
 * 为什么用系统提示词段而不是改请求参数：对话请求由 agent loop 构造，插件没有
 * 每轮改写 `maxTokens` 的入口；能稳定影响模型取向的合法位置就是提示词本身。
 * 段文本在组装时求值，关闭时返回空串 —— `renderPrompt` 会丢弃空段，等于没注册。
 */
/** 系统提示词段的唯一名字（重复注册会抛错，所以用命名空间前缀）。 */
export const QUALITY_SECTION = 'prompt-optimizer:generation-quality'

/**
 * 段的位置：persona 前缀（0）之后、第一方工具指导（1000+）之前。
 * 选 400 是因为 500 起是计划/团队策略，把预算取向放在它们前面更自然。
 */
export const QUALITY_SECTION_ORDER = 400

/** 段文本。三句话各管一件事：放开长度、守住可用性、不越权覆盖用户的明确要求。 */
export const QUALITY_TEXT = [
  '【输出预算】本次对话不限制输出长度，不要为了简短而省略必要步骤、例子或边界条件。',
  '优先保证完整、正确、可直接使用；宁可写长，也不要让读者需要追问。',
  '用户明确要求简短、限定字数或指定格式时，以用户的要求为准。',
].join('\n')

/** 当前是否开启；由 `apply` 用配置初始化，由设置端点更新。 */
let enabled = false

/**
 * 设置开关。
 * @param {unknown} value - 期望的布尔值；非 `true` 一律视为关闭。
 */
export function setGenerationQuality(value) {
  enabled = value === true
}

/** @returns {boolean} 是否开启。 */
export function isGenerationQuality() {
  return enabled
}

/**
 * 组装时求值的段文本：关闭时返回空串。
 * @returns {string} 段文本。
 */
export function generationQualityText() {
  return enabled ? QUALITY_TEXT : ''
}

/**
 * 在系统提示词上注册该段。
 *
 * @param {object} systemPrompt - `ctx.systemPrompt` 服务。
 * @returns {() => void} 注销段的 disposer。
 */
export function registerGenerationQualitySection(systemPrompt) {
  return systemPrompt.section({
    name: QUALITY_SECTION,
    order: QUALITY_SECTION_ORDER,
    text: () => generationQualityText(),
    // 段里没有 {{变量}}，关掉插值避免未来有人往里写占位符时静默失败。
    interpolate: false,
  })
}
