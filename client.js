/**
 * dsh-prompt-optimizer —— 浏览器半身：输入框下方的「启动优化 / 恢复原文」。
 *
 * 外壳格式与 `dsh-550c-boot/lib/client.js` 一致：只注册 factory，模块副作用在
 * 物化时执行；导出 `name` / `inject` / `apply`，由客户端 Cordis 装载。
 *
 * 为什么手写而不是加一套构建：这份 UI 只有一个组件 + 一个弹层，React 由平台
 * 种子提供（`require('react')` / `require('react-dom')`），没有 JSX 就没有
 * 构建的必要 —— 少一个「产物没重新构建」的失败模式。
 *
 * 挂载位置：`conversation.composer.dock`（list 槽位，输入卡片下方那行）。
 * 不用 `conversation.composer.bar`：那是 single 槽位，注册即遮蔽原生输入栏
 * （模型选择、附件、发送全得自己重建），代价远大于收益。
 */
window.__ModuleLoader__.load({
  id: 'dsh-prompt-optimizer',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement

    /** 端点前缀。 */
    const BASE = '/dsh-prompt-optimizer'
    /** 单次改写的最长等待；超时就中止，避免按钮永远转圈。 */
    const REQUEST_TIMEOUT_MS = 150000
    /** 恢复确认的第二击有效期。 */
    const CONFIRM_WINDOW_MS = 4000
    /** 错误提示自动消失时间。 */
    const ERROR_TTL_MS = 6000

    /**
     * 每个会话的恢复点。
     *
     * 只记「最初那份原文」和「当前被写回的改写结果」。二次优化不覆盖 original，
     * 所以「恢复原文」永远回到用户自己写的那一版，不会沿着 A→B→C 漂移。
     * 放模块作用域而不是组件状态：会话切换会重挂组件，状态不能跟着丢。
     */
    const stashBySession = new Map()
    /** 每个会话在飞的请求，插件卸载时统一中止。 */
    const inflight = new Map()

    // ────────────────────────────── 网络 ──────────────────────────────

    /** 发一个 JSON 请求，返回解析后的对象；非 2xx 抛错（带服务端 code）。 */
    async function requestJson(path, options) {
      const response = await fetch(`${BASE}${path}`, options)
      let payload
      try {
        payload = await response.json()
      } catch {
        throw new Error(`服务端返回了非 JSON（HTTP ${response.status}）`)
      }
      if (!response.ok || payload.ok === false) {
        const error = new Error(payload.error ?? `HTTP ${response.status}`)
        error.code = payload.code
        throw error
      }
      return payload
    }

    /** 读设置。 */
    const loadSettings = () => requestJson('/settings', { method: 'GET' })

    /** 写设置（只写给出的键）。 */
    const saveSettings = patch => requestJson('/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    })

    /**
     * 请求改写。
     *
     * `prompt` 与 `unlimitedTokens` 随请求一起发：设置可能在请求发出后才改，
     * 让服务端读全局就会出现「结果和当前配置对不上」的错位。
     */
    function optimize(text, snapshot, signal) {
      const body = { text }
      if (snapshot !== undefined) {
        if (typeof snapshot.rewritePrompt === 'string') body.prompt = snapshot.rewritePrompt
        if (typeof snapshot.unlimitedTokens === 'boolean') body.unlimitedTokens = snapshot.unlimitedTokens
      }
      return requestJson('/optimize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      })
    }

    // ────────────────────────────── 样式 ──────────────────────────────

    /** 按钮：用 currentColor 描边，深浅主题都跟着走，不依赖具体色值。 */
    function buttonStyle(options) {
      const { active = false, disabled = false } = options ?? {}
      return {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        height: 24,
        padding: '0 10px',
        fontSize: 12,
        lineHeight: '22px',
        borderRadius: 999,
        border: '1px solid',
        borderColor: 'currentColor',
        background: active ? 'currentColor' : 'transparent',
        color: active ? 'Canvas' : 'inherit',
        opacity: disabled ? 0.45 : 0.85,
        cursor: disabled ? 'not-allowed' : 'pointer',
        fontFamily: 'inherit',
        whiteSpace: 'nowrap',
      }
    }

    /** 一组按钮的外框：贴在输入卡片下方，不抢视觉。 */
    const rowStyle = {
      display: 'flex',
      alignItems: 'center',
      gap: 8,
      flexWrap: 'wrap',
      margin: '2px 0 0 2px',
      opacity: 0.92,
    }

    const hintStyle = { fontSize: 11, opacity: 0.62, lineHeight: '16px' }
    const errorStyle = { fontSize: 11, color: '#e5484d', lineHeight: '16px' }

    const backdropStyle = {
      position: 'fixed',
      inset: 0,
      zIndex: 2147483000,
      background: 'rgba(0, 0, 0, 0.45)',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: 24,
    }

    /** 弹层用 CSS 系统色，保证在任何主题下都是「一深一浅」的配对。 */
    const panelStyle = {
      width: 'min(720px, 100%)',
      maxHeight: 'min(80vh, 720px)',
      display: 'flex',
      flexDirection: 'column',
      gap: 10,
      padding: 16,
      borderRadius: 12,
      border: '1px solid',
      borderColor: 'color-mix(in srgb, CanvasText 22%, transparent)',
      background: 'Canvas',
      color: 'CanvasText',
      fontFamily: 'inherit',
      boxShadow: 'none',
    }

    const textareaStyle = {
      width: '100%',
      minHeight: 260,
      resize: 'vertical',
      padding: 10,
      fontSize: 12,
      lineHeight: 1.6,
      fontFamily: 'inherit',
      borderRadius: 8,
      border: '1px solid',
      borderColor: 'color-mix(in srgb, CanvasText 22%, transparent)',
      background: 'Field',
      color: 'FieldText',
    }

    // ────────────────────────────── 状态机 ──────────────────────────────

    /**
     * 输入框编辑事务的状态机。纯函数，不依赖 React，也不碰 DOM。
     *
     * 状态：`idle`（无恢复点）/ `busy`（请求在飞）/ `applied`（已替换、可回滚）。
     * 四条转移覆盖全部路径：
     *   start    每次点击，保留已有恢复点
     *   success  写入恢复点（original 由调用方决定，二次优化时是「最初原文」）
     *   failure  回到有恢复点之前的状态，草稿一个字不动
     *   restore / sent  清空恢复点
     */
    const INITIAL_STATE = { status: 'idle', stash: null }

    function reduceComposer(state, action) {
      switch (action.type) {
        case 'session':
          return action.stash === undefined || action.stash === null
            ? INITIAL_STATE
            : { status: 'applied', stash: action.stash }
        case 'start':
          return { status: 'busy', stash: state.stash }
        case 'success':
          return { status: 'applied', stash: { original: action.original, applied: action.text } }
        case 'failure':
          return { status: state.stash === null ? 'idle' : 'applied', stash: state.stash }
        case 'restore':
        case 'sent':
          return INITIAL_STATE
        default:
          return state
      }
    }

    /**
     * 宿主是否支持某个设置键。
     *
     * 页面刷新会加载新的 client.js，而宿主进程只有重启才换代码；没有这个判断，
     * 旧宿主上会出现「按钮点了才报错」的哑弹。老宿主不播报 `features`，
     * 按它当年确实支持的两个键处理。
     *
     * @param {object | null} settings - `GET /settings` 的响应。
     * @param {string} key - 设置键名。
     * @returns {boolean} 是否应渲染对应控件。
     */
    function supports(settings, key) {
      const features = settings !== null && Array.isArray(settings.features) ? settings.features : null
      if (features === null) return key === 'rewritePrompt' || key === 'unlimitedTokens'
      return features.includes(key)
    }

    /**
     * 当前该渲染哪些开关。
     * @param {object | null} settings - 设置响应。
     * @returns {{rewriteSize: boolean, unlimitedToken: boolean}} 两个开关的可见性。
     */
    function visibleToggles(settings) {
      return {
        rewriteSize: settings !== null && supports(settings, 'unlimitedTokens'),
        unlimitedToken: settings !== null && supports(settings, 'generationQualityMode'),
      }
    }

    /** 本次优化的恢复点：已有恢复点就用最初原文，否则用当前草稿。 */
    function originalFor(state, draft) {
      return state.stash === null ? draft : state.stash.original
    }

    /** 优化后草稿被改过 —— 恢复会丢弃这些修改，需要二次确认。 */
    function needsConfirm(state, draft) {
      return state.status === 'applied'
        && state.stash !== null
        && draft.trim() !== state.stash.applied.trim()
    }

    // ────────────────────────────── 组件 ──────────────────────────────

    /**
     * dock 条目本体。
     *
     * props 由槽位注入：`useInput` / `inputActions` / `sessionId`（见 slot 目录的
     * standardProps）。三个都不做可选判断地按序调用，保证 hook 顺序稳定。
     */
    function OptimizerDock(props) {
      const useInputFace = typeof props.useInput === 'function' ? props.useInput : () => undefined
      const sessionId = props.sessionId
      const inputActions = props.inputActions

      const draft = useInputFace(state => state.draft) ?? ''
      const phase = useInputFace(state => state.phase) ?? 'plain'
      const occurrenceCount = useInputFace(state => (state.occurrences ? state.occurrences.length : 0)) ?? 0

      const [state, dispatch] = React.useReducer(reduceComposer, undefined, () => {
        const saved = sessionId === undefined ? undefined : stashBySession.get(sessionId)
        return saved === undefined ? INITIAL_STATE : { status: 'applied', stash: saved }
      })
      const [error, setError] = React.useState('')
      const [confirming, setConfirming] = React.useState(false)
      const [settings, setSettings] = React.useState(null)
      const [dialogOpen, setDialogOpen] = React.useState(false)

      const sessionRef = React.useRef(sessionId)
      const confirmTimer = React.useRef(null)
      const errorTimer = React.useRef(null)

      /** 清掉延迟回调，避免卸载后 setState。 */
      React.useEffect(() => () => {
        if (confirmTimer.current !== null) clearTimeout(confirmTimer.current)
        if (errorTimer.current !== null) clearTimeout(errorTimer.current)
        // 卸载时把在飞请求全部中止：这里不认会话，认「本组件发起过哪些」。
        for (const controller of inflight.values()) {
          try {
            controller.abort()
          } catch {
            // 已经结束。
          }
        }
        inflight.clear()
      }, [])

      /** 会话切换：换成该会话自己的恢复点，别的会话的历史不串进来。 */
      React.useEffect(() => {
        if (sessionRef.current === sessionId) return
        sessionRef.current = sessionId
        dispatch({
          type: 'session',
          stash: sessionId === undefined ? undefined : stashBySession.get(sessionId),
        })
        setConfirming(false)
        setError('')
      }, [sessionId])

      /** 消息发出去了：这一轮编辑事务结束，恢复点立即失效。 */
      React.useEffect(() => {
        if (phase !== 'sending') return
        if (sessionId !== undefined) stashBySession.delete(sessionId)
        dispatch({ type: 'sent' })
        setConfirming(false)
      }, [phase])

      /** 进页面读一次设置；失败就静默 —— 按钮仍可用，服务端会回落到自己的配置。 */
      React.useEffect(() => {
        let alive = true
        loadSettings()
          .then((payload) => { if (alive) setSettings(payload) })
          .catch(() => { if (alive) setSettings(null) })
        return () => { alive = false }
      }, [])

      /** 显示一条会自己消失的错误。 */
      const showError = (message) => {
        setError(message)
        if (errorTimer.current !== null) clearTimeout(errorTimer.current)
        errorTimer.current = setTimeout(() => setError(''), ERROR_TTL_MS)
      }

      const busy = state.status === 'busy'
      const hasStash = state.stash !== null
      const editedSinceOptimize = needsConfirm(state, draft)
      const emptyDraft = draft.trim() === ''
      const blockedByReference = occurrenceCount > 0

      /** 点击「启动优化」。 */
      const startOptimize = () => {
        if (busy) return
        if (emptyDraft) return
        if (blockedByReference) {
          showError('草稿里有引用（@文件/@命令），替换会丢掉它们，请先移除')
          return
        }
        if (sessionId === undefined) return

        // 首次优化：恢复点取当前草稿。二次优化：保留最初的原文不动。
        const original = originalFor(state, draft)
        const controller = new AbortController()
        inflight.set(sessionId, controller)
        const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)

        dispatch({ type: 'start' })
        setError('')
        setConfirming(false)

        optimize(draft, settings ?? undefined, controller.signal)
          .then((payload) => {
            if (controller.signal.aborted) return
            stashBySession.set(sessionId, { original, applied: payload.text })
            dispatch({ type: 'success', original, text: payload.text })
            inputActions.setDraft(payload.text)
          })
          .catch((failure) => {
            // 失败不写草稿：停在原状态，光标和内容都不动。
            dispatch({ type: 'failure' })
            if (controller.signal.aborted) showError('已取消或超时（150 秒），草稿未修改')
            else showError(failure.message ?? '改写失败')
          })
          .finally(() => {
            clearTimeout(timeout)
            if (inflight.get(sessionId) === controller) inflight.delete(sessionId)
          })
      }

      /** 点击「恢复原文」；草稿在优化后被改过则要求第二击确认。 */
      const restore = () => {
        if (state.stash === null || sessionId === undefined) return
        if (editedSinceOptimize && !confirming) {
          setConfirming(true)
          if (confirmTimer.current !== null) clearTimeout(confirmTimer.current)
          confirmTimer.current = setTimeout(() => setConfirming(false), CONFIRM_WINDOW_MS)
          return
        }
        inputActions.setDraft(state.stash.original)
        stashBySession.delete(sessionId)
        dispatch({ type: 'restore' })
        setConfirming(false)
      }

      /**
       * 切换一个布尔设置：先乐观更新，失败回滚。
       *
       * 两个开关共用这一条路径 —— 它们的差别只在键名与文案，
       * 分两套实现只会让「回滚时改错键」这种 bug 有机会出现。
       */
      const toggleSetting = (key) => {
        if (settings === null) return
        const next = !(settings[key] === true)
        setSettings({ ...settings, [key]: next })
        saveSettings({ [key]: next })
          .then((payload) => setSettings(payload))
          .catch((failure) => {
            setSettings(current => (current === null ? current : { ...current, [key]: !next }))
            showError(`保存开关失败：${failure.message}`)
          })
      }

      const buttons = [
        h('button', {
          key: 'run',
          type: 'button',
          style: buttonStyle({ disabled: busy || emptyDraft }),
          disabled: busy || emptyDraft,
          title: emptyDraft ? '先写点东西再优化' : '用你的改写指令把草稿改写成可执行的 prompt',
          onClick: startOptimize,
        }, busy ? '优化中…' : '启动优化'),
      ]

      if (hasStash) {
        buttons.push(h('button', {
          key: 'restore',
          type: 'button',
          style: buttonStyle({ disabled: busy }),
          disabled: busy,
          title: editedSinceOptimize ? '优化后你改过草稿，恢复会丢掉这些修改' : '回到优化前的那份草稿',
          onClick: restore,
        }, confirming ? '确认恢复（将丢弃修改）' : '恢复原文'))
      }

      const toggles = visibleToggles(settings)

      // ① 改写篇幅：只管「启动优化」把草稿改写成指令这一步。
      const expandRewrite = settings !== null && settings.unlimitedTokens === true
      if (toggles.rewriteSize) buttons.push(h('button', {
        key: 'rewrite-size',
        type: 'button',
        style: buttonStyle({ active: expandRewrite, disabled: settings === null }),
        disabled: settings === null,
        'aria-pressed': expandRewrite,
        title: expandRewrite
          ? '改写草稿时不限篇幅（结果可能明显变长）'
          : '改写草稿时保持紧凑（不超过原文约 1.6 倍）',
        onClick: () => toggleSetting('unlimitedTokens'),
      }, expandRewrite ? '改写篇幅：展开' : '改写篇幅：紧凑'))

      // ② 无限 token：改的是模型在对话里正常回答时的取向，与改写无关。
      const unlimited = settings !== null && settings.generationQualityMode === true
      if (toggles.unlimitedToken) buttons.push(h('button', {
        key: 'generation-quality',
        type: 'button',
        style: buttonStyle({ active: unlimited, disabled: settings === null }),
        disabled: settings === null,
        'aria-pressed': unlimited,
        title: unlimited
          ? '无限 token：开 —— 系统提示词已告诉模型输出预算不是限制，回答会展开细节'
          : '无限 token：关 —— 打开后模型会把完整性放在简洁之前（不改真实输出上限）',
        onClick: () => toggleSetting('generationQualityMode'),
      }, unlimited ? '无限 token：开' : '无限 token：关'))

      buttons.push(h('button', {
        key: 'edit',
        type: 'button',
        style: buttonStyle({ disabled: settings === null }),
        disabled: settings === null,
        title: '编辑「启动优化」使用的改写提示词',
        onClick: () => setDialogOpen(true),
      }, '改写提示词'))

      const children = [h('div', { key: 'row', style: rowStyle }, buttons)]
      if (blockedByReference) {
        children.push(h('div', { key: 'ref', style: hintStyle }, '草稿含引用，优化前请先移除（替换会丢掉 @文件 / @命令）'))
      }
      if (error !== '') children.push(h('div', { key: 'err', style: errorStyle }, error))

      if (dialogOpen && settings !== null) {
        children.push(h(PromptDialog, {
          key: 'dialog',
          settings,
          onClose: () => setDialogOpen(false),
          onSaved: (payload) => {
            setSettings(payload)
            setDialogOpen(false)
          },
          onError: showError,
        }))
      }

      return h('div', null, children)
    }

    /**
     * 改写提示词编辑弹层。
     *
     * portal 到 `document.body`：槽位契约明确写了 docked composer 会裁切
     * fixed 覆盖层，留在原地会被输入框容器剪掉。
     */
    function PromptDialog(props) {
      const { settings, onClose, onSaved, onError } = props
      const [text, setText] = React.useState(settings.rewritePrompt)
      const [saving, setSaving] = React.useState(false)

      const save = () => {
        if (saving) return
        const trimmed = text.trim()
        if (trimmed === '') {
          onError('改写提示词不能为空；想恢复默认请点「恢复默认」')
          return
        }
        setSaving(true)
        saveSettings({ rewritePrompt: trimmed })
          .then(payload => onSaved(payload))
          .catch((failure) => onError(`保存失败：${failure.message}`))
          .finally(() => setSaving(false))
      }

      const panel = h('div', {
        style: panelStyle,
        onMouseDown: event => event.stopPropagation(),
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': '改写提示词',
      }, [
        h('div', { key: 'title', style: { fontSize: 14, fontWeight: 500 } }, '改写提示词'),
        h('div', { key: 'desc', style: { fontSize: 12, opacity: 0.7, lineHeight: 1.6 } },
          '「启动优化」把草稿交给模型改写时会带上这段指令。写清你要的风格与边界，'
          + '例如是否保留口语、是否补输出格式、是否允许增补例子。'),
        h('textarea', {
          key: 'area',
          style: textareaStyle,
          value: text,
          spellCheck: false,
          onChange: event => setText(event.target.value),
        }),
        h('div', {
          key: 'meta',
          style: { display: 'flex', justifyContent: 'space-between', fontSize: 11, opacity: 0.62 },
        }, [
          h('span', { key: 'len' }, `${text.length} / ${settings.limits?.rewritePrompt ?? 20000} 字符`),
          h('span', { key: 'tip' }, '保存后立即生效，不影响进行中的请求'),
        ]),
        h('div', {
          key: 'actions',
          style: { display: 'flex', justifyContent: 'flex-end', gap: 8 },
        }, [
          h('button', {
            key: 'default',
            type: 'button',
            style: buttonStyle({}),
            onClick: () => setText(settings.defaults.rewritePrompt),
          }, '恢复默认'),
          h('button', {
            key: 'cancel',
            type: 'button',
            style: buttonStyle({}),
            onClick: onClose,
          }, '取消'),
          h('button', {
            key: 'save',
            type: 'button',
            style: buttonStyle({ disabled: saving }),
            disabled: saving,
            onClick: save,
          }, saving ? '保存中…' : '保存'),
        ]),
      ])

      return ReactDOM.createPortal(
        h('div', { style: backdropStyle, onMouseDown: onClose }, panel),
        document.body,
      )
    }

    // ────────────────────────────── 插件 ──────────────────────────────

    /** 注册 dock 条目；槽位不存在时 `inject` 会等它出现再跑。 */
    function apply(ctx) {
      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register(
        { name: 'conversation.composer.dock', id: 'prompt-optimizer', order: -10 },
        OptimizerDock,
      ))

      // 插件停用/重载：中止所有在飞请求，别让页面卸载后还在烧 token。
      ctx.effect(() => () => {
        for (const controller of inflight.values()) {
          try {
            controller.abort()
          } catch {
            // 已经结束。
          }
        }
        inflight.clear()
      })
    }

    // 纯函数状态机在浏览器里只被组件用；暴露出来是为了让离线测试直接驱动它，
    // 不必挂载 React。除测试外不要依赖这些名字。
    exports.__state = { INITIAL_STATE, reduceComposer, originalFor, needsConfirm, supports, visibleToggles }

    exports.name = 'prompt-optimizer'
    exports.inject = ['slots']
    exports.apply = apply
    return module.exports
  },
})
