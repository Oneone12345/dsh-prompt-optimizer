/**
 * 回归基线：同一任务 + 同一批评测用例的历史最优，存下来供下次对照。
 *
 * 目的是防退化 —— 单次闭环只看「本轮候选之间谁高」，很容易在换了一批评测集
 * 之后把整体水平调低而不自知。基线让「不如上次」这件事在报告里显形，
 * 而不是安静地被采纳。
 *
 * 键取「任务描述 + 用例输入」的哈希：同一任务换了用例，数字本来就不可比，
 * 不该拿旧分压新分。
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { resolveDshHome } from './config.js'

/** 基线文件位置。 */
const FILE_NAME = 'prompt-optimizer-baselines.json'
/** 最多保留多少条基线，避免文件长期膨胀。 */
const ENTRY_LIMIT = 200

/**
 * 基线键：任务描述 + 排序后的用例输入。
 * @param {string} task - 任务描述。
 * @param {ReadonlyArray<{input: string}>} cases - 评测用例。
 * @returns {string} 16 位十六进制摘要。
 */
export function baselineKey(task, cases) {
  const inputs = cases.map(item => String(item.input ?? '').trim()).sort().join('\u0000')
  return createHash('sha1').update(`${task}\u0000${inputs}`).digest('hex').slice(0, 16)
}

/** 读整份基线表；文件不存在或损坏都当空表。 */
export function readBaselines() {
  try {
    const raw = fs.readFileSync(path.join(resolveDshHome(), FILE_NAME), 'utf8')
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * 取某任务的基线。
 * @param {string} key - 基线键。
 * @returns {{prompt: string, score: number, rawScore: number, chars: number, at: string} | undefined} 基线；不存在时 `undefined`。
 */
export function readBaseline(key) {
  const entry = readBaselines()[key]
  if (entry === null || typeof entry !== 'object') return undefined
  if (typeof entry.prompt !== 'string' || entry.prompt.trim() === '') return undefined
  if (typeof entry.score !== 'number' || !Number.isFinite(entry.score)) return undefined
  return entry
}

/**
 * 写入/更新基线。
 *
 * 只保留分数更高的那条：基线的作用是「最低可接受水平」，被低分覆盖等于失去意义。
 *
 * @param {string} key - 基线键。
 * @param {{prompt: string, score: number, rawScore: number, chars: number, task?: string}} record - 新结果。
 * @returns {{updated: boolean, previous?: object, current: object}} 是否更新及前后值。
 */
export function saveBaseline(key, record) {
  const all = readBaselines()
  const previous = all[key]
  const better = previous === undefined
    || typeof previous.score !== 'number'
    || record.score > previous.score
  if (!better) return { updated: false, previous, current: previous ?? record }

  const current = {
    prompt: record.prompt,
    score: record.score,
    rawScore: record.rawScore,
    chars: record.chars,
    task: record.task === undefined ? undefined : String(record.task).slice(0, 400),
    at: new Date().toISOString(),
  }
  const next = { ...all, [key]: current }

  // 按时间保留最近 N 条，防止无限增长。
  const entries = Object.entries(next)
  if (entries.length > ENTRY_LIMIT) {
    entries.sort((a, b) => String(b[1]?.at ?? '').localeCompare(String(a[1]?.at ?? '')))
    for (const [stale] of entries.slice(ENTRY_LIMIT)) delete next[stale]
  }

  try {
    const home = resolveDshHome()
    fs.mkdirSync(home, { recursive: true })
    const file = path.join(home, FILE_NAME)
    const temp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    fs.renameSync(temp, file)
  } catch (error) {
    // 基线是增强项：写不进去不能拖垮本次优化。
    return { updated: false, previous, current: previous ?? record, error }
  }
  return { updated: true, previous, current }
}

/**
 * 把「本次最优」与「回归基线」放在同一套用例上比较。
 *
 * 两边都必须是**当前这批用例**上的分数，否则比的是两把尺子。
 *
 * @param {number} bestScore - 本次最优分。
 * @param {number} baselineScore - 基线在当前用例上重跑得到的分数。
 * @returns {{delta: number, regressed: boolean, verdict: string}} 比较结果与一句结论。
 */
export function compareWithBaseline(bestScore, baselineScore) {
  const delta = Number((bestScore - baselineScore).toFixed(2))
  if (delta < 0) {
    return {
      delta,
      regressed: true,
      verdict: `不如回归基线（${bestScore.toFixed(2)} < ${baselineScore.toFixed(2)}），建议保留旧版本`,
    }
  }
  if (delta === 0) {
    return { delta, regressed: false, verdict: '与回归基线持平，没有实质改进' }
  }
  return { delta, regressed: false, verdict: `优于回归基线 +${delta}` }
}
