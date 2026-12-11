/**
 * `{{变量}}` 占位符的提取与校验。
 *
 * 规则「改写后必须保留原提示词里的占位符」写在文档里只是承诺；这里把它变成
 * 两个可调用的函数，让改写与候选生成在返回给用户之前就能判定是否违约。
 *
 * 变量名的写法与 DSH 系统提示词一致：`[a-z][a-z0-9_]*`，见 `dsh-system-prompt`
 * 的插值规则。形如 `{{Foo}}` 或 `{{1x}}` 的片段按字面文本处理，不算占位符。
 */

/** 占位符正则；`matchAll` 需要全局标志。 */
export const PLACEHOLDER_PATTERN = /\{\{([a-z][a-z0-9_]*)\}\}/g

/**
 * 列出一段文本里的占位符名（去重、按字典序）。
 * @param {string} text - 任意文本。
 * @returns {string[]} 变量名，不含花括号。
 */
export function extractPlaceholders(text) {
  const found = new Set()
  for (const match of String(text ?? '').matchAll(PLACEHOLDER_PATTERN)) {
    found.add(match[1])
  }
  return [...found].sort()
}

/**
 * 源文本里有、候选文本里丢掉的占位符。
 * @param {string} source - 原文。
 * @param {string} candidate - 改写/候选结果。
 * @returns {string[]} 被丢掉的变量名；空数组表示全部保留。
 */
export function missingPlaceholders(source, candidate) {
  const kept = new Set(extractPlaceholders(candidate))
  return extractPlaceholders(source).filter(name => !kept.has(name))
}

/**
 * 把变量名渲染回占位符写法，用于提示模型要保留什么。
 * @param {readonly string[]} names - 变量名。
 * @returns {string} 形如 `{{style}}、{{cwd}}`。
 */
export function renderPlaceholders(names) {
  return names.map(name => `{{${name}}}`).join('、')
}
