/**
 * 插件配置：默认值、用户级文件覆盖、行内 config 覆盖。
 *
 * 优先级（后者覆盖前者）：内置默认 < `$DSH_HOME/prompt-optimizer.json` <
 * cordis 行里的 `config`。
 *
 * 不导出 schemastery 的 `Config`：这样插件不 import 任何 `@deepseek-ai/*`，
 * 少一条「模块解析不到 ⇒ fiber FAILED」的失败路径；校验在这里手写并给出
 * 可读的错误信息。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 默认改写提示词：把用户草稿改写成可执行的指令，而不是换一种说法。 */
export const DEFAULT_REWRITE_PROMPT = [
  '你是提示词工程师。用户在输入框里写了一段想让模型执行的话，你要把它改写成更清晰、更可执行的指令，然后只输出改写后的正文。',
  '',
  '改写要求：',
  '1. 保留用户的原意与全部约束，不新增用户没要求的目标，不替用户做决定。',
  '2. 补齐让执行者不歧义的信息：目标、输入、输出格式、边界条件。信息缺失时写成「若…则…」的条件，绝不编造具体事实。',
  '3. 把模糊形容词换成可判定的标准（数量、格式、单位、判定边界）。',
  '4. 原文里的专有名词、代码、路径、变量占位符（如 {{name}}）、引用块一律原样保留。',
  '5. 不要写「你应该」「请注意」这类对读者说话的空话，直接写成给执行者的指令。',
  '6. 只输出改写后的提示词正文：不要解释、不要加「改写后：」之类的前缀、不要用代码块包裹。',
].join('\n')

/** 改写提示词允许的最大长度（字符）。 */
export const REWRITE_PROMPT_LIMIT = 20000

/** 内置默认值。 */
export const DEFAULTS = {
  /** 目标模型（被评测的模型）路由与模型名。 */
  provider: 'deepseek-account',
  model: 'deepseek-flash',
  /** 判定模型；留空表示与目标模型相同。 */
  judgeProvider: '',
  judgeModel: '',
  /** 迭代轮数。 */
  rounds: 3,
  /** 每轮候选数。 */
  candidates: 3,
  /** 同一阶段内的并发模型调用数。 */
  concurrency: 3,
  /** 一次工具调用的模型调用上限（硬预算，超了就停）。 */
  maxCalls: 120,
  /** 长度惩罚：每 1000 字符扣多少分（0–10 制，默认 0.3）。 */
  lengthPenalty: 0.3,
  /** 生成候选时的采样温度。 */
  temperature: 0.7,
  /** 单次生成/评测的输出上限。 */
  maxTokens: 1600,
  /** 产物目录；留空表示 `<cwd>/.dsh-prompt-optimizer`。 */
  outDir: '',
  /** 输入框「启动优化」使用的改写提示词。 */
  rewritePrompt: DEFAULT_REWRITE_PROMPT,
  /** 改写提示词时的质量优先：不计 token，只求可用性。 */
  unlimitedTokens: false,
  /** 对话生成时的质量优先：让 agent 知道输出预算不是限制。 */
  generationQualityMode: false,
}


/** DSH home：`$DSH_HOME` 优先，否则 `~/.dsh`。 */
export function resolveDshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return path.join(os.homedir(), '.dsh')
}

/** 读用户级配置文件；不存在或坏掉都只当没有。 */
function readUserConfig() {
  return readUserConfigRaw()
}

/**
 * 读用户级配置文件的原始内容（不合并默认值）。
 * @returns {Record<string, unknown>} 文件里的对象；文件不存在或解析失败返回空对象。
 */
export function readUserConfigRaw() {
  const file = path.join(resolveDshHome(), 'prompt-optimizer.json')
  try {
    const raw = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * 原子地合并写入用户级配置文件（临时文件 + rename）。
 *
 * 只覆盖传入的键，其余键原样保留 —— 界面保存「改写提示词」时不能顺手把
 * provider / rounds 这些手工配置抹掉。
 * @param {Record<string, unknown>} patch - 要写入的键。
 */
export function writeUserConfig(patch) {
  const home = resolveDshHome()
  fs.mkdirSync(home, { recursive: true })
  const file = path.join(home, 'prompt-optimizer.json')
  const merged = { ...readUserConfigRaw(), ...patch }
  const temp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temp, `${JSON.stringify(merged, null, 2)}\n`, 'utf8')
  fs.renameSync(temp, file)
  return merged
}


/** 取正整数，非法值回落到默认。 */
function positiveInt(value, fallback, { min = 1, max = 1000 } = {}) {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  const i = Math.trunc(n)
  if (i < min) return fallback
  return Math.min(i, max)
}

/** 取非负有限数。 */
function nonNegative(value, fallback) {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

/** 取字符串，空串视作未设置。 */
function str(value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

/** 取多行提示词：允许换行，限长，空值回落默认。 */
function promptText(value, fallback) {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  if (trimmed === '') return fallback
  return trimmed.length > REWRITE_PROMPT_LIMIT ? trimmed.slice(0, REWRITE_PROMPT_LIMIT) : trimmed
}

/**
 * 合并并规范化配置。
 * @param {object | undefined} rowConfig - cordis 行里的 config。
 * @param {object} [overrides] - 单次工具调用的参数覆盖（已由调用方校验过类型）。
 * @returns {typeof DEFAULTS} 规范化后的配置。
 */
export function resolveConfig(rowConfig, overrides = {}) {
  const merged = { ...DEFAULTS, ...readUserConfig(), ...(rowConfig ?? {}), ...(overrides ?? {}) }
  const out = {
    provider: str(merged.provider, DEFAULTS.provider),
    model: str(merged.model, DEFAULTS.model),
    judgeProvider: str(merged.judgeProvider, ''),
    judgeModel: str(merged.judgeModel, ''),
    rounds: positiveInt(merged.rounds, DEFAULTS.rounds, { min: 1, max: 12 }),
    candidates: positiveInt(merged.candidates, DEFAULTS.candidates, { min: 1, max: 8 }),
    concurrency: positiveInt(merged.concurrency, DEFAULTS.concurrency, { min: 1, max: 16 }),
    maxCalls: positiveInt(merged.maxCalls, DEFAULTS.maxCalls, { min: 1, max: 5000 }),
    lengthPenalty: nonNegative(merged.lengthPenalty, DEFAULTS.lengthPenalty),
    temperature: nonNegative(merged.temperature, DEFAULTS.temperature),
    maxTokens: positiveInt(merged.maxTokens, DEFAULTS.maxTokens, { min: 64, max: 32768 }),
    outDir: str(merged.outDir, ''),
    rewritePrompt: promptText(merged.rewritePrompt, DEFAULTS.rewritePrompt),
    unlimitedTokens: merged.unlimitedTokens === true,
    generationQualityMode: merged.generationQualityMode === true,
  }
  if (out.judgeProvider === '') out.judgeProvider = out.provider
  if (out.judgeModel === '') out.judgeModel = out.model
  return out
}

/** 产物目录的绝对路径。 */
export function resolveOutDir(config, baseDir) {
  const dir = config.outDir !== '' ? config.outDir : path.join(baseDir ?? process.cwd(), '.dsh-prompt-optimizer')
  return path.resolve(dir)
}
