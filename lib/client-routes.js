/**
 * 浏览器半身用的三个 HTTP 端点：改写、读设置、写设置。
 *
 * 为什么走 `webServer` 路由而不是 agent 工具：输入框按钮是**用户点击**触发的，
 * 它不该变成一轮对话（会往会话里塞一条消息、还要等模型决定要不要调工具）。
 * 这里直接同步回一段文本，客户端原子替换草稿。
 *
 * 为什么设置存宿主文件而不是 localStorage：桌面壳页面来自 `dsh-app://`
 * 自定义协议，Web Storage 能否用取决于该 scheme 是否被注册成标准协议 ——
 * 不押注这个，写 `$DSH_HOME/prompt-optimizer.json` 在任何形态下都一样。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { DEFAULT_REWRITE_PROMPT, REWRITE_PROMPT_LIMIT, resolveConfig, resolveOutDir, writeUserConfig } from './config.js'
import { setGenerationQuality } from './generation-quality.js'
import { listRuns, readRun, safeRunName, writeRunIndex } from './runs.js'
import { DRAFT_LIMIT, rewriteDraft } from './rewrite.js'

/** 改写端点。 */
export const OPTIMIZE_ROUTE = '/dsh-prompt-optimizer/optimize'
/** 设置读写端点。 */
export const SETTINGS_ROUTE = '/dsh-prompt-optimizer/settings'
/** 历史运行端点。 */
export const RUNS_ROUTE = '/dsh-prompt-optimizer/runs'
/** 请求体上限：草稿上限 20000 字符，1 MiB 足够。 */
const BODY_LIMIT = 1024 * 1024

/** 统一的 JSON 回复。 */
function reply(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  })
  res.end(text)
}

/**
 * 读完整个请求体并解析为 JSON 对象。
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @returns {Promise<Record<string, unknown>>} 解析后的对象（空体返回 `{}`）。
 */
export function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > BODY_LIMIT) {
        settled = true
        const error = new Error('请求体过大')
        error.code = 'BODY_TOO_LARGE'
        reject(error)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('error', (error) => {
      if (settled) return
      settled = true
      reject(error)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {})
      } catch {
        const error = new Error('请求体不是合法 JSON')
        error.code = 'INVALID_JSON'
        reject(error)
      }
    })
  })
}

/** 设置端点支持的可写字段。浏览器半身按它决定渲染哪些开关。 */
export const SETTINGS_FEATURES = ['rewritePrompt', 'unlimitedTokens', 'generationQualityMode', 'runs']

/**
 * 设置端点的响应体：当前生效值 + 可恢复的默认值 + 上限 + 能力清单。
 * @param {object} rowConfig - 插件行的 config。
 * @returns {{rewritePrompt: string, unlimitedTokens: boolean, generationQualityMode: boolean, defaults: object, limits: object, features: string[]}} 设置快照。
 */
export function settingsPayload(rowConfig) {
  const config = resolveConfig(rowConfig)
  return {
    rewritePrompt: config.rewritePrompt,
    unlimitedTokens: config.unlimitedTokens,
    generationQualityMode: config.generationQualityMode,
    defaults: { rewritePrompt: DEFAULT_REWRITE_PROMPT },
    limits: { rewritePrompt: REWRITE_PROMPT_LIMIT, draft: DRAFT_LIMIT },
    // 能力清单：浏览器半身据此决定渲染哪些开关。
    // 页面刷新会加载新的 client.js，但宿主进程只有重启才换代码 ——
    // 没有这份清单，旧宿主上会出现「按钮点了才报错」的哑弹。
    features: SETTINGS_FEATURES,
  }
}

/**
 * 校验并落盘一次设置修改。
 *
 * 只接受 `rewritePrompt` 与 `unlimitedTokens` 两个键；其余键忽略而不是报错，
 * 这样客户端版本较新时也不会把整次保存打回。
 * @param {Record<string, unknown>} body - 请求体。
 * @param {object} rowConfig - 插件行的 config（用于回报合并后的生效值）。
 * @returns {{rewritePrompt: string, unlimitedTokens: boolean, defaults: object, limits: object}} 写入后的设置快照。
 * @throws {Error} 当两个键都没给、或值类型/长度非法时。
 */
export function applySettingsPatch(body, rowConfig) {
  /** @type {Record<string, unknown>} */
  const patch = {}
  if (Object.hasOwn(body, 'rewritePrompt')) {
    const value = body.rewritePrompt
    if (typeof value !== 'string') {
      const error = new Error('rewritePrompt 必须是字符串')
      error.code = 'INVALID_SETTINGS'
      throw error
    }
    const trimmed = value.trim()
    if (trimmed === '') {
      const error = new Error('rewritePrompt 不能为空；想恢复默认请点「恢复默认」')
      error.code = 'INVALID_SETTINGS'
      throw error
    }
    if (trimmed.length > REWRITE_PROMPT_LIMIT) {
      const error = new Error(`rewritePrompt 超过上限 ${REWRITE_PROMPT_LIMIT} 字符`)
      error.code = 'INVALID_SETTINGS'
      throw error
    }
    patch.rewritePrompt = trimmed
  }
  if (Object.hasOwn(body, 'unlimitedTokens')) {
    if (typeof body.unlimitedTokens !== 'boolean') {
      const error = new Error('unlimitedTokens 必须是布尔值')
      error.code = 'INVALID_SETTINGS'
      throw error
    }
    patch.unlimitedTokens = body.unlimitedTokens
  }
  if (Object.hasOwn(body, 'generationQualityMode')) {
    if (typeof body.generationQualityMode !== 'boolean') {
      const error = new Error('generationQualityMode 必须是布尔值')
      error.code = 'INVALID_SETTINGS'
      throw error
    }
    patch.generationQualityMode = body.generationQualityMode
  }
  if (Object.keys(patch).length === 0) {
    const error = new Error('没有可写入的字段（只接受 rewritePrompt / unlimitedTokens / generationQualityMode）')
    error.code = 'INVALID_SETTINGS'
    throw error
  }
  writeUserConfig(patch)
  // 系统提示词段读的是内存开关，写盘之后立刻同步，否则要等重启才生效。
  if (Object.hasOwn(patch, 'generationQualityMode')) setGenerationQuality(patch.generationQualityMode)
  return settingsPayload(rowConfig)
}

/** 从请求体里取可选的路由覆盖。 */
function routeOverrides(body, config) {
  return {
    provider: typeof body.provider === 'string' && body.provider.trim() !== '' ? body.provider.trim() : config.provider,
    model: typeof body.model === 'string' && body.model.trim() !== '' ? body.model.trim() : config.model,
    unlimitedTokens: typeof body.unlimitedTokens === 'boolean' ? body.unlimitedTokens : config.unlimitedTokens,
    rewritePrompt: typeof body.prompt === 'string' && body.prompt.trim() !== '' ? body.prompt : config.rewritePrompt,
  }
}

/** 错误码到 HTTP 状态的映射：客户端据此决定提示什么，而不是解析文案。 */
const STATUS_BY_CODE = {
  EMPTY_TEXT: 400,
  TEXT_TOO_LONG: 400,
  BODY_TOO_LARGE: 413,
  INVALID_JSON: 400,
  INVALID_SETTINGS: 400,
  NO_LLM: 503,
  // 结构上可解析、语义上违约：模型把占位符写丢了。
  PLACEHOLDER_LOST: 422,
  EMPTY_RESULT: 422,
  // 推理吃光了输出预算，正文没产出。
  OUTPUT_TRUNCATED: 422,
  REASONING_ONLY: 422,
}

/**
 * `POST /optimize`：一次改写，成功才回 200，客户端据此原子替换草稿。
 * @param {object} ctx - Cordis 上下文。
 * @param {object} rowConfig - 插件行的 config。
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @param {import('node:http').ServerResponse} res - 响应。
 */
async function handleOptimize(baseDir, ctx, rowConfig, req, res) {
  // `ctx.get()` 是 Cordis 的免 inject 读法；直接读 `ctx.llm` 会抛
  // "cannot get property \"llm\" without inject"，且一次点击就能把宿主带崩。
  const llm = typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm
  if (!llm || typeof llm.stream !== 'function') {
    reply(res, 503, { ok: false, code: 'NO_LLM', error: 'llm 服务未挂载，无法改写' })
    return
  }

  let body
  try {
    body = await readJsonBody(req)
  } catch (error) {
    reply(res, STATUS_BY_CODE[error.code] ?? 400, { ok: false, code: error.code ?? 'BAD_REQUEST', error: error.message })
    return
  }

  if (typeof body.text !== 'string') {
    reply(res, 400, { ok: false, code: 'INVALID_BODY', error: 'text 必须是字符串' })
    return
  }

  // 客户端断开就把模型调用一起取消，别让一次误点继续烧 token。
  const controller = new AbortController()
  res.on('close', () => {
    if (!res.writableEnded) controller.abort()
  })

  const config = resolveConfig(rowConfig)
  const overrides = routeOverrides(body, config)

  try {
    const result = await rewriteDraft(ctx, {
      text: body.text,
      rewritePrompt: overrides.rewritePrompt,
      unlimitedTokens: overrides.unlimitedTokens,
      provider: overrides.provider,
      model: overrides.model,
      signal: controller.signal,
    })
    if (res.writableEnded || controller.signal.aborted) return

    // 记一条改写记录：按钮点过就该在「最近优化」里留痕，否则用户会以为没生效。
    // 写盘失败只影响记录，不影响这次改写本身。
    let runDir
    try {
      const configNow = resolveConfig(rowConfig)
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      runDir = path.join(resolveOutDir(configNow, baseDir ?? process.cwd()), `${stamp}-rewrite`)
      await fs.mkdir(runDir, { recursive: true })
      await fs.writeFile(path.join(runDir, 'before.md'), `${body.text}\n`, 'utf8')
      await fs.writeFile(path.join(runDir, 'after.md'), `${result.text}\n`, 'utf8')
      await writeRunIndex(runDir, {
        kind: 'rewrite',
        startedAt: new Date(Date.now() - result.ms).toISOString(),
        finishedAt: new Date().toISOString(),
        task: '',
        provider: overrides.provider,
        model: overrides.model,
        baseline: null,
        best: null,
        delta: null,
        rounds: 0,
        calls: result.calls,
        cases: 0,
        rewrite: {
          charsBefore: result.sourceChars,
          charsAfter: result.resultChars,
          unlimitedTokens: overrides.unlimitedTokens,
          repaired: result.repaired === true,
          retried: result.retried === true,
        },
      })
    } catch {
      runDir = undefined
    }

    reply(res, 200, { ok: true, ...result, ...runDir === undefined ? {} : { runDir } })
  } catch (error) {
    if (controller.signal.aborted || res.writableEnded) return
    const code = error?.code ?? 'LLM_FAILED'
    reply(res, STATUS_BY_CODE[code] ?? 502, { ok: false, code, error: error?.message ?? String(error) })
  }
}

/** `GET|PUT /settings`。 */
async function handleSettings(rowConfig, req, res) {
  const method = String(req.method ?? 'GET').toUpperCase()
  if (method === 'GET') {
    reply(res, 200, { ok: true, ...settingsPayload(rowConfig) })
    return
  }
  if (method !== 'PUT' && method !== 'POST') {
    reply(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '只用 GET 或 PUT' })
    return
  }
  let body
  try {
    body = await readJsonBody(req)
  } catch (error) {
    reply(res, STATUS_BY_CODE[error.code] ?? 400, { ok: false, code: error.code ?? 'BAD_REQUEST', error: error.message })
    return
  }
  try {
    reply(res, 200, { ok: true, ...applySettingsPatch(body, rowConfig) })
  } catch (error) {
    reply(res, STATUS_BY_CODE[error.code] ?? 500, { ok: false, code: error.code ?? 'WRITE_FAILED', error: error.message })
  }
}

/**
 * `GET /runs`：列出历史运行；带 `?name=` 时返回单次详情。
 *
 * 只读、只认产物根目录下的直接子目录名（白名单校验），不跟随符号链接路径。
 * @param {string} baseDir - 产物根目录的基准目录。
 * @param {object} rowConfig - 插件行的 config。
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @param {import('node:http').ServerResponse} res - 响应。
 */
async function handleRuns(baseDir, rowConfig, req, res) {
  const method = String(req.method ?? 'GET').toUpperCase()
  if (method !== 'GET') {
    reply(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '只用 GET' })
    return
  }

  const root = resolveOutDir(resolveConfig(rowConfig), baseDir)
  let name
  let limit = 30
  try {
    const url = new URL(String(req.url ?? '/'), 'http://localhost')
    name = url.searchParams.get('name') ?? undefined
    const rawLimit = url.searchParams.get('limit')
    if (rawLimit !== null) {
      const parsed = Number(rawLimit)
      if (Number.isInteger(parsed) && parsed > 0) limit = Math.min(parsed, 100)
    }
  } catch {
    // URL 解析失败按无参处理。
  }

  if (name !== undefined) {
    if (safeRunName(name) === undefined) {
      reply(res, 400, { ok: false, code: 'INVALID_RUN_NAME', error: '运行目录名不合法' })
      return
    }
    const detail = await readRun(root, name)
    if (detail === undefined) {
      reply(res, 404, { ok: false, code: 'RUN_NOT_FOUND', error: '没有这次运行' })
      return
    }
    reply(res, 200, { ok: true, root, ...detail })
    return
  }

  reply(res, 200, { ok: true, root, runs: await listRuns(root, limit) })
}

/**
 * 把 handler 包成「永不向宿主抛异常」的形式。
 *
 * webServer 的 handler 是同步调用的；抛出去的错误会穿过 http 监听器，把整个宿主
 * 进程以 exit 1 结束（实测：一次 /optimize 点击就能崩掉 DSH）。插件的问题只应该
 * 变成一次 500，所以这里同时兜住同步抛错与未处理的 Promise 拒绝。
 *
 * @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => unknown} handler - 实际处理函数。
 * @returns {(req: object, res: object) => void} 包装后的 handler。
 */
export function guard(handler) {
  return (req, res) => {
    Promise.resolve()
      .then(() => handler(req, res))
      .catch((error) => {
        try {
          if (!res.writableEnded) {
            reply(res, 500, { ok: false, code: 'HANDLER_CRASH', error: error?.message ?? String(error) })
          }
        } catch {
          // 响应已发出或连接已断：不再二次写。
        }
      })
  }
}

/**
 * 在 webServer 上注册三个端点。
 *
 * @param {object} child - 带 `webServer` 服务的子上下文。
 * @param {object} ctx - 插件上下文（取 `llm`）。
 * @param {object} rowConfig - 插件行的 config。
 * @returns {() => void} 注销全部路由。
 */
export function registerClientRoutes(child, ctx, rowConfig, baseDir) {
  const disposers = [
    child.webServer.register({
      kind: 'exact',
      path: OPTIMIZE_ROUTE,
      handler: guard((req, res) => handleOptimize(baseDir, ctx, rowConfig, req, res)),
    }),
    child.webServer.register({
      kind: 'exact',
      path: SETTINGS_ROUTE,
      handler: guard((req, res) => handleSettings(rowConfig, req, res)),
    }),
    child.webServer.register({
      kind: 'exact',
      path: RUNS_ROUTE,
      handler: guard((req, res) => handleRuns(baseDir ?? process.cwd(), rowConfig, req, res)),
    }),
  ]
  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // 已随上下文回收。
      }
    }
  }
}
