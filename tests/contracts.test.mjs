/**
 * 从文档搬进代码的两条约定：评分公式、占位符写法。
 *
 * 这两个都是「文档里一句话、代码里到处用」的东西，所以各自抽成纯函数，
 * 用断言锁住口径 —— 改公式时测试会先响，而不是等报告数字对不上。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { scoreOf } from '../lib/bench.js'
import { extractPlaceholders, missingPlaceholders, renderPlaceholders } from '../lib/placeholders.js'

test('总分 = 平均分 − 长度惩罚，且不为负', () => {
  const perCase = [{ score: 10 }, { score: 5 }, { score: 0 }]
  const result = scoreOf(perCase, 2000, { lengthPenalty: 0.3 })
  assert.equal(result.rawScore, 5)
  assert.equal(result.penalty, 0.6)
  assert.equal(result.score, 4.4)

  // 惩罚大于平均分时夹到 0，不出现负分。
  const clamped = scoreOf([{ score: 0.5 }], 4000, { lengthPenalty: 0.3 })
  assert.equal(clamped.penalty, 1.2)
  assert.equal(clamped.score, 0)
})

test('质量优先模式取消长度惩罚', () => {
  const perCase = [{ score: 6 }]
  assert.equal(scoreOf(perCase, 5000, { lengthPenalty: 0.3, unlimitedTokens: true }).penalty, 0)
  assert.equal(scoreOf(perCase, 5000, { lengthPenalty: 0.3, unlimitedTokens: true }).score, 6)
})

test('空评测集给 0 分而不是 NaN', () => {
  const result = scoreOf([], 120, { lengthPenalty: 0.3 })
  assert.equal(result.rawScore, 0)
  assert.equal(result.score, 0)
})

test('占位符只认 [a-z][a-z0-9_]* 的写法', () => {
  const text = '用 {{style}} 回答，保留 {{cwd}}，不要动 {{Foo}}、{{1x}} 和 {{ }}'
  assert.deepEqual(extractPlaceholders(text), ['cwd', 'style'])
  assert.deepEqual(extractPlaceholders('没有变量'), [])
  assert.deepEqual(extractPlaceholders('{{style}} 与 {{style}}'), ['style'], '同名只算一个')
})

test('missingPlaceholders 只报被丢掉的，不报新增的', () => {
  const source = '按 {{style}} 写，注意 {{cwd}}。'
  assert.deepEqual(missingPlaceholders(source, '按 {{style}} 写，注意 {{cwd}}。'), [])
  assert.deepEqual(missingPlaceholders(source, '按 {{style}} 写。'), ['cwd'])
  assert.deepEqual(missingPlaceholders(source, '按 {{style}} 写，注意 {{cwd}}，参考 {{extra}}。'), [])
  assert.deepEqual(missingPlaceholders(source, '按 {{STYLE}} 写，注意 {{cwd}}。'), ['style'], '大小写不同即为丢失')
})

test('renderPlaceholders 还原成可读写法', () => {
  assert.equal(renderPlaceholders(['cwd', 'style']), '{{cwd}}、{{style}}')
  assert.equal(renderPlaceholders([]), '')
})
