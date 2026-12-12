/**
 * 产物渲染：Markdown 报告、最优提示词、行级 diff。
 *
 * 报告是给人复核用的，所以每一条得分都带着理由，diff 保留未改动上下文，
 * 结论区只写能被产物验证的事实（基线多少、最优多少、差在哪几例）。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { writeRunIndex } from './runs.js'

/** 截断到指定长度，超出加省略号并标出原长度。 */
export function clip(text, max = 160) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  return `${flat.slice(0, max)}…（共 ${flat.length} 字）`
}

/** 表格单元格转义：竖线与换行会破坏 Markdown 表格。 */
function cell(text) {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

/** 生成 Markdown 表格。 */
function table(header, rows) {
  const head = `| ${header.map(cell).join(' | ')} |`
  const divider = `| ${header.map(() => '---').join(' | ')} |`
  const body = rows.map(row => `| ${row.map(cell).join(' | ')} |`)
  return [head, divider, ...body].join('\n')
}

/** 数字格式化：一位小数。 */
function num(value) {
  return Number.isFinite(value) ? value.toFixed(1) : '—'
}

/**
 * 行级 LCS diff。
 *
 * 超过 `limit` 行就不做 LCS（内存与时间都会失控），退化为「全文替换」概述。
 * @param {string} before - 原文。
 * @param {string} after - 新文。
 * @param {number} [limit] - 行数上限。
 * @returns {Array<{type: ' ' | '-' | '+', line: string}>} diff 行。
 */
export function lineDiff(before, after, limit = 1200) {
  const a = before.split('\n')
  const b = after.split('\n')
  if (a.length > limit || b.length > limit) {
    return [
      ...a.map(line => ({ type: '-', line })),
      ...b.map(line => ({ type: '+', line })),
    ]
  }
  const n = a.length
  const m = b.length
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const out = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: ' ', line: a[i] })
      i += 1
      j += 1
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: '-', line: a[i] })
      i += 1
    } else {
      out.push({ type: '+', line: b[j] })
      j += 1
    }
  }
  while (i < n) {
    out.push({ type: '-', line: a[i] })
    i += 1
  }
  while (j < m) {
    out.push({ type: '+', line: b[j] })
    j += 1
  }
  return out
}

/** 标准 unified diff 风格的文本。 */
export function unifiedDiff(before, after, { context = 2, limit = 1200 } = {}) {
  const rows = lineDiff(before, after, limit)
  const keep = new Set()
  rows.forEach((row, index) => {
    if (row.type === ' ') return
    for (let k = Math.max(0, index - context); k <= Math.min(rows.length - 1, index + context); k += 1) {
      keep.add(k)
    }
  })
  const lines = []
  let lastKept = -2
  rows.forEach((row, index) => {
    if (!keep.has(index)) {
      if (index === lastKept + 1 && index > 0 && keep.has(index - 1)) lines.push('@@ …')
      return
    }
    lines.push(`${row.type}${row.line}`)
    lastKept = index
  })
  const changed = rows.filter(row => row.type !== ' ').length
  const header = `--- 原始提示词\n+++ 最优提示词\n@@ 共 ${changed} 行改动 @@`
  return `${header}\n${lines.length === 0 ? '（无文本差异）' : lines.join('\n')}`
}

/**
 * 写出全部产物。
 *
 * @param {string} dir - 产物目录（绝对路径）。
 * @param {object} result - 优化结果。
 * @param {object} [result.regression] - 回归基线对照，存在时报告多一节。
 * @param {'optimize'|'seed'} [result.kind] - 本次产物的来源。
 * @returns {Promise<{dir: string, bestFile: string, reportFile: string, diffFile: string, roundsFile: string, runFile: string}>} 产物路径。
 */
export async function writeArtifacts(dir, result) {
  const {
    task, initial, best, rounds, config, budget, startedAt, finishedAt, scopeLabel, regression,
    kind = 'optimize',
  } = result
  await fs.mkdir(dir, { recursive: true })

  const bestFile = path.join(dir, 'best.md')
  const reportFile = path.join(dir, 'report.md')
  const diffFile = path.join(dir, 'diff.txt')
  const roundsFile = path.join(dir, 'rounds.jsonl')

  await fs.writeFile(bestFile, `${best.prompt}\n`, 'utf8')
  await fs.writeFile(
    roundsFile,
    rounds.map(round => JSON.stringify({
      round: round.round,
      candidates: round.candidates.map(candidate => ({
        hint: candidate.hint,
        score: candidate.eval.score,
        rawScore: candidate.eval.rawScore,
        chars: candidate.eval.chars,
        perCase: candidate.eval.perCase.map(item => ({ index: item.index, score: item.score, reason: item.reason })),
      })),
      bestSoFar: round.bestSoFar,
    })).join('\n'),
    'utf8',
  )
  const diffText = unifiedDiff(initial.prompt, best.prompt)
  await fs.writeFile(diffFile, `${diffText}\n`, 'utf8')

  const roundRows = rounds.flatMap(round => round.candidates.map((candidate, index) => [
    `R${round.round}`,
    `#${index + 1}`,
    candidate.hint,
    num(candidate.eval.rawScore),
    num(candidate.eval.score),
    candidate.eval.chars,
    round.bestIndex === index
      ? (round.adopted ? '★ 采纳' : '本轮最佳（未超越此前最优）')
      : '',
  ]))

  const caseRows = best.eval.perCase.map((item, index) => {
    const before = initial.eval.perCase[index]
    return [
      index + 1,
      `${num(before?.score ?? 0)} → ${num(item.score)}`,
      clip(item.input, 60),
      clip(before?.output ?? '', 50),
      clip(item.output, 50),
      clip(item.reason, 60),
    ]
  })

  const improved = best.eval.score > initial.eval.score
  const delta = best.eval.score - initial.eval.score
  const lines = [
    '# 提示词优化报告',
    '',
    `- 生成时间：${startedAt} → ${finishedAt}`,
    `- 目标模型：\`${config.provider}/${config.model}\``,
    `- 判定模型：\`${config.judgeProvider}/${config.judgeModel}\``,
    `- 迭代：${rounds.length} 轮 × ${config.candidates} 候选；用例 ${best.eval.perCase.length} 条`,
    `- 模型调用：${budget.calls}/${budget.maxCalls} 次（input ${budget.inputTokens} tok / output ${budget.outputTokens} tok）`,
    scopeLabel === undefined ? '' : `- 初始提示词来源：${scopeLabel}`,
    '',
    '## 结论',
    '',
    improved
      ? `最优提示词比基线高 **${delta.toFixed(2)} 分**（${num(initial.eval.score)} → ${num(best.eval.score)}，0–10 制，已计入长度惩罚）。`
      : `**没有找到比基线更好的候选**（基线 ${num(initial.eval.score)}，最优 ${num(best.eval.score)}）。`
        + '先别采纳：通常是评测集太小、判定标准太模糊，或基线本身已经贴着上限；加大用例数或补充 `expect` 后重试更靠谱。',
    '',
    `- 基线：${num(initial.eval.rawScore)} 分（原始）/ ${initial.eval.chars} 字符`,
    `- 最优：${num(best.eval.rawScore)} 分（原始）/ ${best.eval.chars} 字符`,
    `- 长度惩罚系数：每 1000 字符 −${config.lengthPenalty} 分`,
    '',
    `- 最优提示词：\`${bestFile}\``,
    `- 逐例对比：见下表`,
    `- diff：\`${diffFile}\``,
    '',
    ...regression === undefined ? [] : [
      '## 回归基线',
      '',
      `- 上次最优（${regression.at === undefined ? '时间未知' : regression.at}）在当前用例上重跑：${num(regression.replay)}`,
      `- 本次最优：${num(best.eval.score)}（${regression.verdict}）`,
      regression.regressed
        ? '- **建议不采纳本次结果**：旧版本在同一批用例上更好。'
        : '- 基线已更新为本次结果（若更高）。',
      '',
    ],
    '## 逐轮候选',
    '',
    roundRows.length === 0 ? '（无候选）' : table(
      ['轮次', '候选', '变异方向', '原始分', '计入长度后', '字符', '结果'],
      roundRows,
    ),
    '',
    '## 逐例对比（基线 → 最优）',
    '',
    caseRows.length === 0 ? '（无用例）' : table(
      ['#', '得分', '输入', '基线输出', '最优输出', '判定理由'],
      caseRows,
    ),
    '',
    '## 最优提示词全文',
    '',
    '```text',
    best.prompt,
    '```',
    '',
    '## 与基线的差异',
    '',
    '```diff',
    diffText,
    '```',
    '',
    '## 怎么接进 DSH',
    '',
    '1. 想让它成为所有会话的系统提示词尾部，把上面「最优提示词全文」写进',
    '   `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 里 `@deepseek-ai/dsh-system-prompt` 那一行的',
    '   `config.personaSuffix`（注意该行 `config` 是整行替换，别漏掉其他字段）。',
    '2. 只想让它影响某个 agent，就在该 agent 的 preset 里注册同名的 `deployment:persona-suffix` 段。',
    '3. 改完重启 DSH（或等 HMR 重载）再跑一轮 `prompt_score` 复核——报告里的分数是历史快照，不是持续保证。',
    '',
  ]

  await fs.writeFile(reportFile, `${lines.filter(line => line !== undefined).join('\n')}\n`, 'utf8')

  // 机器可读索引：历史面板与回归基线都用它，字段保持稳定。
  const runFile = path.join(dir, 'run.json')
  await writeRunIndex(dir, {
    kind,
    startedAt,
    finishedAt,
    task: clip(task, 400),
    provider: config.provider,
    model: config.model,
    baseline: { score: Number(initial.eval.score.toFixed(2)), rawScore: Number(initial.eval.rawScore.toFixed(2)), chars: initial.eval.chars },
    best: { score: Number(best.eval.score.toFixed(2)), rawScore: Number(best.eval.rawScore.toFixed(2)), chars: best.eval.chars },
    delta: Number((best.eval.score - initial.eval.score).toFixed(2)),
    rounds: rounds.length,
    calls: budget.calls,
    cases: best.eval.perCase.length,
    ...regression === undefined ? {} : {
      regression: {
        replay: Number(regression.replay.toFixed(2)),
        delta: regression.delta,
        regressed: regression.regressed,
      },
    },
  })

  return { dir, bestFile, reportFile, diffFile, roundsFile, runFile }
}
