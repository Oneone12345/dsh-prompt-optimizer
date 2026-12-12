/**
 * 运行记录：每次优化在产物目录里留一份机器可读的 `run.json`，
 * 历史面板据此列出「什么时候、什么任务、基线多少、最优多少」。
 *
 * 为什么要有独立索引而不是让客户端解析 report.md：报告是给人看的，
 * 格式会随文案调整；索引是给程序看的，字段稳定、可排序、可裁剪。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

/** 索引文件名。 */
export const RUN_INDEX = 'run.json'

/** 目录名白名单：拒绝 `..`、斜杠、驱动符等一切可能越界的写法。 */
const NAME_PATTERN = /^[A-Za-z0-9._-]+$/

/**
 * 校验一个运行目录名是否可安全拼接。
 * @param {unknown} name - 目录名。
 * @returns {string | undefined} 合法时返回原名，否则 `undefined`。
 */
export function safeRunName(name) {
  if (typeof name !== 'string' || name === '' || name === '.' || name === '..') return undefined
  if (!NAME_PATTERN.test(name)) return undefined
  return name
}

/**
 * 原子写入运行索引。
 * @param {string} dir - 运行目录。
 * @param {object} record - 索引内容（字段见 {@link listRuns} 的返回值）。
 * @returns {Promise<object>} 实际写入的对象。
 */
export async function writeRunIndex(dir, record) {
  const payload = { version: 1, ...record, dir: path.basename(dir) }
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, RUN_INDEX)
  const temp = `${file}.${process.pid}.tmp`
  await fs.writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  await fs.rename(temp, file)
  return payload
}

/** 取文件的 mtime 作为时间戳兜底。 */
async function mtimeOf(file) {
  try {
    const stat = await fs.stat(file)
    return stat.mtime.toISOString()
  } catch {
    return undefined
  }
}

/**
 * 读一个运行目录的索引；没有索引的旧目录按文件时间兜底。
 * @param {string} dir - 运行目录绝对路径。
 * @param {string} name - 目录名。
 * @returns {Promise<object | undefined>} 索引对象；目录无任何产物时 `undefined`。
 */
async function readIndex(dir, name) {
  try {
    const raw = await fs.readFile(path.join(dir, RUN_INDEX), 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ...parsed, dir: name, legacy: false }
    }
  } catch {
    // 没有索引：继续用文件系统兜底。
  }

  const bestFile = path.join(dir, 'best.md')
  const seedFile = path.join(dir, 'seed.md')
  const hasBest = await fs.stat(bestFile).then(() => true, () => false)
  const hasSeed = await fs.stat(seedFile).then(() => true, () => false)
  if (!hasBest && !hasSeed) return undefined

  return {
    dir: name,
    legacy: true,
    kind: hasSeed && !hasBest ? 'seed' : 'optimize',
    startedAt: (await mtimeOf(hasBest ? bestFile : seedFile)) ?? new Date(0).toISOString(),
    task: '',
    baseline: null,
    best: null,
    delta: null,
  }
}

/** 按 `startedAt` 倒序比较。 */
function newestFirst(a, b) {
  return String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? ''))
}

/**
 * 列出历史运行。
 * @param {string} rootDir - 产物根目录。
 * @param {number} [limit] - 最多返回条数。
 * @returns {Promise<object[]>} 索引数组，新的在前。
 */
export async function listRuns(rootDir, limit = 30) {
  let entries
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true })
  } catch {
    return []
  }
  const names = entries
    .filter(entry => entry.isDirectory())
    .map(entry => safeRunName(entry.name))
    .filter(name => name !== undefined)

  const runs = []
  for (const name of names) {
    const record = await readIndex(path.join(rootDir, name), name)
    if (record !== undefined) runs.push(record)
  }
  runs.sort(newestFirst)
  return runs.slice(0, Math.max(1, limit))
}

/** 单份文本的读取上限，避免把整个报告塞进内存。 */
const TEXT_LIMIT = 200_000

/** 读文本文件，超限截断。 */
async function readTextCapped(file) {
  try {
    const raw = await fs.readFile(file, 'utf8')
    return raw.length > TEXT_LIMIT ? `${raw.slice(0, TEXT_LIMIT)}\n…（已截断）` : raw
  } catch {
    return undefined
  }
}

/**
 * 读一次运行的详情：索引 + 各类产物（报告 / 最优 / 基线 / 用例 / 种子 / 改写前后）。
 * @param {string} rootDir - 产物根目录。
 * @param {string} name - 运行目录名（必须通过 {@link safeRunName}）。
 * @returns {Promise<object | undefined>} 详情；目录不存在时 `undefined`。
 */
export async function readRun(rootDir, name) {
  const safe = safeRunName(name)
  if (safe === undefined) return undefined
  const dir = path.join(rootDir, safe)
  const record = await readIndex(dir, safe)
  if (record === undefined) return undefined
  // before/after 只有改写记录才有：单次改写没有评分报告，详情页按类型取用。
  const [report, best, baseline, cases, seed, before, after] = await Promise.all([
    readTextCapped(path.join(dir, 'report.md')),
    readTextCapped(path.join(dir, 'best.md')),
    readTextCapped(path.join(dir, 'baseline.md')),
    readTextCapped(path.join(dir, 'cases.jsonl')),
    readTextCapped(path.join(dir, 'seed.md')),
    readTextCapped(path.join(dir, 'before.md')),
    readTextCapped(path.join(dir, 'after.md')),
  ])
  return { record, report, best, baseline, cases, seed, before, after }
}
