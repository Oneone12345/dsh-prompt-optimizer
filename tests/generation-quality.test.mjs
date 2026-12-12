/**
 * 「生成质量」开关的测试。
 *
 * 它和 `unlimitedTokens` 是两个东西：那个只管改写草稿，这个改的是模型在对话里
 * 正常回答时的取向。这里锁住三件事：段文本随开关求值、注册参数正确、
 * 设置端点写入后内存态立刻同步（否则要等重启才生效）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  QUALITY_SECTION,
  QUALITY_SECTION_ORDER,
  QUALITY_TEXT,
  generationQualityText,
  isGenerationQuality,
  registerGenerationQualitySection,
  setGenerationQuality,
} from '../lib/generation-quality.js'
import { SETTINGS_ROUTE, registerClientRoutes, settingsPayload } from '../lib/client-routes.js'
import { resolveConfig } from '../lib/config.js'

const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-po-quality-'))
process.env.DSH_HOME = home

/** 假 systemPrompt：记下注册参数，并允许手动触发文本求值。 */
function fakeSystemPrompt() {
  const sections = []
  return {
    sections,
    section(definition) {
      sections.push(definition)
      return () => {}
    },
  }
}

/** 最小可用的 req/res。 */
function fakeRequest(body) {
  const listeners = new Map()
  const req = {
    method: 'PUT',
    headers: {},
    on(event, handler) { listeners.set(event, handler); return req },
    destroy() {},
  }
  setImmediate(() => {
    if (body !== undefined) listeners.get('data')?.(Buffer.from(JSON.stringify(body)))
    listeners.get('end')?.()
  })
  return req
}

function fakeResponse() {
  return {
    statusCode: 0,
    body: '',
    writableEnded: false,
    on() {},
    writeHead(status) { this.statusCode = status },
    end(text) { if (typeof text === 'string') this.body += text; this.writableEnded = true },
    json() { return JSON.parse(this.body) },
  }
}

async function settled(res) {
  for (let i = 0; i < 200 && !res.writableEnded; i += 1) await new Promise(resolve => setTimeout(resolve, 5))
  return res
}

test('关闭时段文本为空，开启后包含三条约束', () => {
  setGenerationQuality(false)
  assert.equal(generationQualityText(), '')
  setGenerationQuality(true)
  const text = generationQualityText()
  assert.match(text, /不限制输出长度/)
  assert.match(text, /宁可写长/)
  assert.match(text, /以用户的要求为准/, '不能覆盖用户明确的字数/格式要求')
  assert.ok(QUALITY_TEXT.includes(text))
  setGenerationQuality(false)
})

test('非 true 的值一律视为关闭', () => {
  setGenerationQuality('yes')
  assert.equal(isGenerationQuality(), false)
  setGenerationQuality(1)
  assert.equal(isGenerationQuality(), false)
  setGenerationQuality(true)
  assert.equal(isGenerationQuality(), true)
  setGenerationQuality(false)
})

test('注册参数：命名空间名字、order 400、关插值、文本按需求值', () => {
  const systemPrompt = fakeSystemPrompt()
  const dispose = registerGenerationQualitySection(systemPrompt)
  assert.equal(typeof dispose, 'function')

  const [definition] = systemPrompt.sections
  assert.equal(definition.name, QUALITY_SECTION)
  assert.equal(definition.order, QUALITY_SECTION_ORDER)
  assert.equal(definition.order, 400)
  assert.equal(definition.interpolate, false, '段里没有变量，关掉插值避免未来静默失败')
  assert.equal(definition.text(), '', '关闭时求值为空串，渲染阶段会丢弃该段')

  setGenerationQuality(true)
  assert.match(definition.text(), /不限制输出长度/)
  setGenerationQuality(false)
})

test('设置端点写盘并立刻同步内存态', async () => {
  setGenerationQuality(false)
  const routes = new Map()
  registerClientRoutes({
    webServer: { register(route) { routes.set(route.path, route.handler); return () => {} } },
  }, { get: () => undefined }, {})

  const res = fakeResponse()
  routes.get(SETTINGS_ROUTE)(fakeRequest({ generationQualityMode: true }), res)
  await settled(res)

  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.json().generationQualityMode, true)
  assert.equal(isGenerationQuality(), true, '不必重启就应生效')

  const raw = JSON.parse(await fs.readFile(path.join(home, 'prompt-optimizer.json'), 'utf8'))
  assert.equal(raw.generationQualityMode, true)

  const get = fakeResponse()
  get.writeHead = get.writeHead
  const getReq = { method: 'GET', headers: {}, on() {}, destroy() {} }
  routes.get(SETTINGS_ROUTE)(getReq, get)
  await settled(get)
  assert.equal(get.json().generationQualityMode, true)

  setGenerationQuality(false)
})

test('拒绝非布尔值，且不改坏已存设置', async () => {
  const routes = new Map()
  registerClientRoutes({
    webServer: { register(route) { routes.set(route.path, route.handler); return () => {} } },
  }, { get: () => undefined }, {})

  const res = fakeResponse()
  routes.get(SETTINGS_ROUTE)(fakeRequest({ generationQualityMode: 'on' }), res)
  await settled(res)
  assert.equal(res.statusCode, 400)
  assert.equal(res.json().code, 'INVALID_SETTINGS')
})

test('配置优先级：默认关 < 用户文件 < 行内 config', async () => {
  const file = path.join(home, 'prompt-optimizer.json')
  await fs.writeFile(file, JSON.stringify({ generationQualityMode: false }), 'utf8')
  assert.equal(resolveConfig({}).generationQualityMode, false)
  assert.equal(settingsPayload({}).generationQualityMode, false)

  await fs.writeFile(file, JSON.stringify({ generationQualityMode: true }), 'utf8')
  assert.equal(resolveConfig({}).generationQualityMode, true, '用户文件可打开')
  assert.equal(resolveConfig({ generationQualityMode: false }).generationQualityMode, false, '行内 config 优先')
})
