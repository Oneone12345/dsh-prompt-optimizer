/**
 * 历史运行索引、历史端点与回归基线的测试。
 *
 * 两块功能共用一份 `run.json`：索引让面板能列出历史，基线让「不如上次」显形。
 * 这里既测纯函数（排序、名字校验、键的稳定性），也测一次真实的工具链路：
 * 连跑两轮同任务，第二轮必须报出与基线的关系。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'

import { listRuns, readRun, safeRunName, writeRunIndex } from '../lib/runs.js'
import {
  baselineKey, compareWithBaseline, readBaseline, readBaselines, saveBaseline,
} from '../lib/baselines.js'
import { OPTIMIZE_ROUTE, RUNS_ROUTE, registerClientRoutes } from '../lib/client-routes.js'
import { apply } from '../index.js'

const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-po-runs-'))
process.env.DSH_HOME = home

/** 造一个带索引的运行目录。 */
async function makeRun(root, name, record) {
  const dir = path.join(root, name)
  await writeRunIndex(dir, record)
  await fs.writeFile(path.join(dir, 'best.md'), `# ${name}\n`, 'utf8')
  await fs.writeFile(path.join(dir, 'report.md'), `# 报告 ${name}\n`, 'utf8')
  return dir
}

test('writeRunIndex 原子写入并回填目录名', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-po-root-'))
  const dir = path.join(root, '2026-01-01T00-00-00-000Z')
  const written = await writeRunIndex(dir, {
    kind: 'optimize',
    startedAt: '2026-01-01T00:00:00.000Z',
    task: '把句子改成列表',
  })
  assert.equal(written.dir, '2026-01-01T00-00-00-000Z')
  const raw = JSON.parse(await fs.readFile(path.join(dir, 'run.json'), 'utf8'))
  assert.equal(raw.version, 1)
  assert.equal(raw.task, '把句子改成列表')
})

test('listRuns 按时间倒序并遵守 limit', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-po-order-'))
  await makeRun(root, 'run-a', { startedAt: '2026-01-01T00:00:00.000Z', task: 'a' })
  await makeRun(root, 'run-b', { startedAt: '2026-03-01T00:00:00.000Z', task: 'b' })
  await makeRun(root, 'run-c', { startedAt: '2026-02-01T00:00:00.000Z', task: 'c' })

  const runs = await listRuns(root)
  assert.deepEqual(runs.map(item => item.dir), ['run-b', 'run-c', 'run-a'])
  assert.equal((await listRuns(root, 2)).length, 2)
  assert.deepEqual(await listRuns(path.join(root, '不存在')), [], '目录不存在时返回空数组')
})

test('没有索引的旧目录靠产物文件兜底，空目录被跳过', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-po-legacy-'))
  const legacy = path.join(root, 'legacy-run')
  await fs.mkdir(legacy, { recursive: true })
  await fs.writeFile(path.join(legacy, 'best.md'), '# old\n', 'utf8')
  await fs.mkdir(path.join(root, 'empty-dir'), { recursive: true })

  const runs = await listRuns(root)
  assert.equal(runs.length, 1)
  assert.equal(runs[0].dir, 'legacy-run')
  assert.equal(runs[0].legacy, true)
  assert.ok(runs[0].startedAt)
})

test('safeRunName 拒绝越界写法', () => {
  assert.equal(safeRunName('2026-01-01T00-00-00-000Z'), '2026-01-01T00-00-00-000Z')
  for (const bad of ['..', '.', '', 'a/b', 'a\\b', 'C:', 'a b', null, 42]) {
    assert.equal(safeRunName(bad), undefined, `应拒绝 ${JSON.stringify(bad)}`)
  }
})

test('readRun 返回索引、报告与最优提示词', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-po-detail-'))
  await makeRun(root, 'run-x', { startedAt: '2026-01-01T00:00:00.000Z', task: '任务' })
  const detail = await readRun(root, 'run-x')
  assert.equal(detail.record.task, '任务')
  assert.match(detail.report, /报告 run-x/)
  assert.match(detail.best, /run-x/)
  assert.equal(await readRun(root, '../etc'), undefined, '越界名字直接拒绝')
  assert.equal(await readRun(root, '不存在'), undefined)
})

/** 假 webServer，捕获路由。 */
function fakeChild() {
  const routes = new Map()
  return {
    routes,
    webServer: { register(route) { routes.set(route.path, route.handler); return () => {} } },
  }
}

function fakeRequest({ method = 'GET', url = '/' } = {}) {
  const req = new PassThrough()
  req.method = method
  req.headers = {}
  req.url = url
  req.end()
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

test('GET /runs 列表、详情与错误码', async () => {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-po-api-'))
  const root = path.join(baseDir, '.dsh-prompt-optimizer')
  await makeRun(root, 'run-1', { startedAt: '2026-01-01T00:00:00.000Z', task: '任务一' })

  const child = fakeChild()
  registerClientRoutes(child, { get: () => undefined }, {}, baseDir)

  const list = fakeResponse()
  child.routes.get(RUNS_ROUTE)(fakeRequest({ url: '/dsh-prompt-optimizer/runs' }), list)
  await settled(list)
  assert.equal(list.statusCode, 200)
  assert.equal(list.json().runs.length, 1)
  assert.equal(list.json().root, root)

  const detail = fakeResponse()
  child.routes.get(RUNS_ROUTE)(fakeRequest({ url: '/dsh-prompt-optimizer/runs?name=run-1' }), detail)
  await settled(detail)
  assert.equal(detail.statusCode, 200)
  assert.match(detail.json().report, /报告 run-1/)

  const bad = fakeResponse()
  child.routes.get(RUNS_ROUTE)(fakeRequest({ url: '/dsh-prompt-optimizer/runs?name=..%2F..' }), bad)
  await settled(bad)
  assert.equal(bad.statusCode, 400)
  assert.equal(bad.json().code, 'INVALID_RUN_NAME')

  const missing = fakeResponse()
  child.routes.get(RUNS_ROUTE)(fakeRequest({ url: '/dsh-prompt-optimizer/runs?name=run-404' }), missing)
  await settled(missing)
  assert.equal(missing.statusCode, 404)

  const wrongMethod = fakeResponse()
  child.routes.get(RUNS_ROUTE)(fakeRequest({ method: 'POST', url: '/dsh-prompt-optimizer/runs' }), wrongMethod)
  await settled(wrongMethod)
  assert.equal(wrongMethod.statusCode, 405)
})

test('基线键只看任务与用例输入，用例顺序无关', () => {
  const a = baselineKey('任务', [{ input: 'x' }, { input: 'y' }])
  const b = baselineKey('任务', [{ input: 'y' }, { input: 'x' }])
  assert.equal(a, b)
  assert.notEqual(a, baselineKey('任务2', [{ input: 'x' }, { input: 'y' }]))
  assert.notEqual(a, baselineKey('任务', [{ input: 'x' }]), '用例变了就不该比')
})

test('基线只保留更高分，低分不覆盖', () => {
  const key = baselineKey('任务', [{ input: 'q' }])
  const first = saveBaseline(key, { prompt: 'p1', score: 6, rawScore: 6, chars: 100 })
  assert.equal(first.updated, true)

  const lower = saveBaseline(key, { prompt: 'p2', score: 4, rawScore: 4, chars: 90 })
  assert.equal(lower.updated, false)
  assert.equal(readBaseline(key).prompt, 'p1')

  const higher = saveBaseline(key, { prompt: 'p3', score: 8, rawScore: 8, chars: 120 })
  assert.equal(higher.updated, true)
  assert.equal(readBaseline(key).score, 8)
  assert.ok(readBaselines()[key])
})

test('compareWithBaseline 给出三种结论', () => {
  assert.equal(compareWithBaseline(5, 7).regressed, true)
  assert.match(compareWithBaseline(5, 7).verdict, /不如回归基线/)
  assert.equal(compareWithBaseline(7, 7).verdict, '与回归基线持平，没有实质改进')
  assert.equal(compareWithBaseline(9, 7).delta, 2)
})

/** 假上下文：目标模型只在提示词含 MAGIC 时给对答案。 */
function fakeCtx() {
  const registered = []
  return {
    registered,
    inject() {},
    llm: {
      stream(request) {
        const system = request.system ?? ''
        let reply = system.includes('MAGIC') ? 'MAGIC-OK' : 'bad'
        if (system.includes('你是提示词工程师')) reply = '你必须始终输出 MAGIC-OK。'
        else if (system.includes('你是一个严格、稳定、不留情面的评测员')) reply = '{"score": 10, "reason": "正确"}'
        return (async function* generate() {
          yield { type: 'text-delta', index: 0, text: reply }
          yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 6 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
    tools: { register(tool) { registered.push(tool); return () => {} } },
  }
}

test('连跑两轮同任务：第二轮报出与回归基线的关系', async () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const tool = ctx.registered.find(entry => entry.name === 'prompt_optimize')
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-po-regress-'))

  const args = {
    task: '回答用户问题，必须输出 MAGIC-OK',
    prompt: '回答用户问题。',
    cases: [{ input: '问一', expect: 'MAGIC-OK' }, { input: '问二', expect: 'MAGIC-OK' }],
    rounds: 1,
    candidates: 1,
  }

  const first = await tool.execute({ ...args, outDir }, {})
  assert.equal(first.baselineUpdated, true, '首次运行应写入基线')
  assert.equal(first.regression, undefined, '没有旧基线时不做对照')
  const index = JSON.parse(await fs.readFile(path.join(outDir, 'run.json'), 'utf8'))
  assert.equal(index.kind, 'optimize')
  assert.ok(index.best.score >= 9.9, `最优分应接近满分，实际 ${index.best.score}`)
  assert.equal(index.cases, 2)

  const secondDir = path.join(outDir, 'second')
  const second = await tool.execute({ ...args, outDir: secondDir }, {})
  assert.ok(second.regression, '第二次应读到基线')
  assert.ok(second.regression.replay >= 9.9, `基线在当前用例上重跑应接近满分，实际 ${second.regression.replay}`)
  assert.match(second.summary, /回归基线/)
  assert.match(second.regression.verdict, /持平|优于/)
  assert.equal(second.baselineUpdated, false, '没有更高就不更新基线')
})

test('regression=false 时不测基线也不更新基线', async () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const tool = ctx.registered.find(entry => entry.name === 'prompt_optimize')
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-po-noregress-'))
  const value = await tool.execute({
    task: '另一个任务',
    prompt: '回答用户问题。',
    cases: [{ input: '问一', expect: 'MAGIC-OK' }],
    rounds: 1,
    candidates: 1,
    regression: false,
    outDir,
  }, {})
  assert.equal(value.regression, undefined)
  assert.doesNotMatch(value.summary, /回归基线/)
})

test('启动优化的一次改写也留记录，并出现在历史列表', async () => {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-po-rewrite-'))
  const llm = {
    stream() {
      return (async function* generate() {
        yield { type: 'text-delta', index: 0, text: '检查以下代码的问题：逐条列出。' }
        yield { type: 'usage', usage: { inputTokens: 6, outputTokens: 8 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const child = fakeChild()
  registerClientRoutes(child, { get: name => (name === 'llm' ? llm : undefined) }, { lengthPenalty: 0 }, baseDir)

  const req = new PassThrough()
  req.method = 'POST'
  req.headers = {}
  const res = fakeResponse()
  child.routes.get(OPTIMIZE_ROUTE)(req, res)
  req.end(JSON.stringify({ text: '帮我看看这段代码' }))
  await settled(res)

  assert.equal(res.statusCode, 200)
  const payload = res.json()
  assert.ok(payload.runDir, '响应应带记录目录')

  const index = JSON.parse(await fs.readFile(path.join(payload.runDir, 'run.json'), 'utf8'))
  assert.equal(index.kind, 'rewrite')
  assert.equal(index.rewrite.charsBefore, 8)
  assert.equal(index.rewrite.charsAfter, payload.resultChars)
  assert.match(await fs.readFile(path.join(payload.runDir, 'after.md'), 'utf8'), /逐条列出/)

  const list = fakeResponse()
  child.routes.get(RUNS_ROUTE)(fakeRequest({ url: '/dsh-prompt-optimizer/runs' }), list)
  await settled(list)
  assert.ok(list.json().runs.some(run => run.kind === 'rewrite'), '改写记录应出现在历史列表')

  // 改写记录没有 report.md，详情页要能靠 before/after 展示。
  const detail = await readRun(path.dirname(payload.runDir), path.basename(payload.runDir))
  assert.equal(detail.report, undefined, '单次改写不产出报告')
  assert.match(detail.before, /帮我看看这段代码/)
  assert.match(detail.after, /逐条列出/)
})
