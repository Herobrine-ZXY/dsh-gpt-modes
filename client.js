/**
 * GPT modes — client half.
 *
 * Adds two compact controls to the composer's right-hand slot:
 *
 *   ∞ 持续   — per-conversation simulated persistent mode (DSH goal auto-continue,
 *              works for every model; implemented in the Host half).
 *   ⚡ 1.5×  — per-conversation OpenAI fast mode for GPT-family models. The
 *              eligible providers are discovered from DSH's provider metadata
 *              (providers whose requests go through llm-pi-ai); Host's fetch
 *              patch adds service_tier=fast and falls back automatically when a
 *              provider rejects it.
 *
 * Both switches are stored in this plugin's Config (`sessions`), written through
 * the config form so the Host's live volatile reference updates immediately.
 */
window.__ModuleLoader__.load({
  id: 'dsh-gpt-modes',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ENTRY_ID = 'gpt-modes'
    const STYLE_ID = 'dsh-gpt-modes-style'
    const SESSION_ID_RE = /^[A-Za-z0-9_.:-]+$/
    const GPT_FAMILY_RE = /^(?:gpt|chatgpt|o\d)(?:[-._]|$)/i

    const CSS = `
.gm-bar{display:inline-flex;align-items:center;gap:6px;margin-right:6px}
.gm-btn{position:relative;display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 10px;border-radius:999px;border:1px solid color-mix(in srgb,currentColor 20%,transparent);background:transparent;color:var(--dsw-alias-label-secondary,currentColor);font:500 12px/1 system-ui,-apple-system,"Segoe UI",sans-serif;letter-spacing:.01em;cursor:pointer;overflow:hidden;isolation:isolate;user-select:none;transition:color .18s ease,background .18s ease,border-color .18s ease,box-shadow .18s ease,transform .12s ease;-webkit-tap-highlight-color:transparent}
.gm-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));color:var(--dsw-alias-label-primary,currentColor)}
.gm-btn:active:not(:disabled){transform:scale(.96)}
.gm-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#6ea8fe);outline-offset:2px}
.gm-btn:disabled{opacity:.6;cursor:default}
.gm-ico{display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;font-size:17px;line-height:1;flex:none}
.gm-label{white-space:nowrap}
.gm-persist.is-on{color:#c4b5fd;border-color:rgba(155,124,255,.58);background:linear-gradient(135deg,rgba(124,92,255,.22),rgba(79,70,229,.10));animation:gm-breathe 2.4s ease-in-out infinite}
.gm-persist.is-on::before{content:"";position:absolute;inset:-1px;border-radius:inherit;padding:1px;background:conic-gradient(from 0deg,rgba(196,181,253,0) 0deg,rgba(196,181,253,.95) 70deg,rgba(124,92,255,0) 150deg,rgba(124,92,255,0) 360deg);-webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask-composite:exclude;animation:gm-spin 2.8s linear infinite;pointer-events:none}
.gm-persist.is-on .gm-ico{filter:drop-shadow(0 0 6px rgba(167,139,250,.95));animation:gm-float 2.4s ease-in-out infinite}
.gm-fast.is-on{color:#ffd28a;border-color:rgba(255,196,100,.58);background:linear-gradient(135deg,rgba(255,176,32,.22),rgba(255,120,0,.08));animation:gm-breathe-fast 1.8s ease-in-out infinite}
.gm-fast.is-on .gm-ico{filter:drop-shadow(0 0 7px rgba(255,190,60,.95));animation:gm-zap 1.8s ease-in-out infinite}
.gm-fast.is-on::after{content:"";position:absolute;inset:0;background:linear-gradient(110deg,transparent 25%,rgba(255,215,130,.28) 42%,rgba(255,255,255,.55) 50%,rgba(255,215,130,.28) 58%,transparent 75%);transform:translateX(-130%);animation:gm-sweep 2.7s ease-in-out infinite;pointer-events:none;mix-blend-mode:screen}
.gm-err{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:50%;background:rgba(239,68,68,.18);color:#f87171;font:700 11px/1 system-ui,sans-serif;cursor:help}
@keyframes gm-spin{to{transform:rotate(360deg)}}
@keyframes gm-breathe{0%,100%{box-shadow:0 0 0 0 rgba(139,92,246,0),inset 0 0 8px rgba(139,92,246,.06)}50%{box-shadow:0 0 14px 1px rgba(139,92,246,.30),inset 0 0 10px rgba(139,92,246,.16)}}
@keyframes gm-breathe-fast{0%,100%{box-shadow:0 0 0 0 rgba(255,170,40,0),inset 0 0 8px rgba(255,170,40,.06)}50%{box-shadow:0 0 14px 1px rgba(255,170,40,.34),inset 0 0 10px rgba(255,170,40,.14)}}
@keyframes gm-float{0%,100%{transform:translateY(0)}50%{transform:translateY(-1px)}}
@keyframes gm-zap{0%,100%{transform:scale(1) rotate(0deg)}42%{transform:scale(1.12) rotate(-5deg)}58%{transform:scale(1.12) rotate(5deg)}}
@keyframes gm-sweep{0%,30%{transform:translateX(-130%)}65%,100%{transform:translateX(130%)}}
@media (prefers-reduced-motion:reduce){.gm-btn,.gm-btn.is-on,.gm-ico,.gm-btn.is-on::before,.gm-btn.is-on::after{animation:none!important}}
`

    function installStyles() {
      try {
        if (typeof document === 'undefined' || !document.head) return
        let style = document.getElementById(STYLE_ID)
        if (style === null) {
          style = document.createElement('style')
          style.id = STYLE_ID
          style.dataset.plugin = 'dsh-gpt-modes'
          document.head.appendChild(style)
        }
        style.textContent = CSS
      } catch {
        // styling is best-effort
      }
    }

    /* ---- Config snapshot helpers (shape: { value: { sessions }, revision }) ---- */
    function sessionsOf(snapshot) {
      try {
        if (Array.isArray(snapshot)) return normalizeSessions(snapshot)
        if (snapshot === null || snapshot === undefined || typeof snapshot !== 'object') return []
        const value = snapshot.value
        if (value === null || value === undefined || typeof value !== 'object') return []
        return normalizeSessions(value.sessions)
      } catch {
        return []
      }
    }

    function normalizeSessions(raw) {
      if (!Array.isArray(raw)) return []
      const out = []
      for (const item of raw) {
        if (item === null || typeof item !== 'object' || typeof item.sessionId !== 'string') continue
        out.push({ sessionId: item.sessionId, fast: item.fast === true, persistent: item.persistent === true })
      }
      return out
    }

    function revisionOf(snapshot) {
      if (snapshot !== null && typeof snapshot === 'object' && typeof snapshot.revision === 'number' && Number.isFinite(snapshot.revision)) return snapshot.revision
      return undefined
    }

    function entryFor(sessions, sessionId) {
      return sessions.find((entry) => entry.sessionId === sessionId) || { sessionId, fast: false, persistent: false }
    }

    /** One conflict-safe write of the whole sessions array. Retries once on a stale revision. */
    function writeSession(form, sessionId, patch) {
      if (typeof sessionId !== 'string' || sessionId.length === 0 || !SESSION_ID_RE.test(sessionId)) {
        return Promise.reject(new Error('invalid session id'))
      }
      const attempt = async () => {
        const snapshot = form.getSnapshot()
        const revision = revisionOf(snapshot)
        const sessions = sessionsOf(snapshot)
        const entry = entryFor(sessions, sessionId)
        const nextEntry = {
          sessionId,
          fast: patch.fast === undefined ? entry.fast : patch.fast === true,
          persistent: patch.persistent === undefined ? entry.persistent : patch.persistent === true,
        }
        const next = sessions.filter((item) => item.sessionId !== sessionId)
        if (nextEntry.fast || nextEntry.persistent) next.push(nextEntry)
        const ops = [{ op: 'set', path: ['sessions'], value: next }]
        const accepted = revision === undefined ? await form.mutate(ops) : await form.mutate(ops, revision)
        if (accepted !== true) throw new Error('save rejected')
        return true
      }
      return attempt().catch(() => attempt())
    }

    function IconBolt() {
      return h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, fill: 'currentColor', 'aria-hidden': true, focusable: 'false' },
        h('path', { d: 'M13.2 2 4.2 13.4h6L9 22l9.8-12.2h-6.4L13.2 2Z' }))
    }

    function ModesBar(props) {
      const { sessionId, form, models, loadFastProviders } = props
      const [pending, setPending] = React.useState('')
      const [error, setError] = React.useState('')
      const [fastProviders, setFastProviders] = React.useState(() => new Set())

      React.useEffect(() => {
        let cancelled = false
        if (typeof loadFastProviders !== 'function') return undefined
        Promise.resolve()
          .then(() => loadFastProviders())
          .then((result) => {
            if (cancelled || !result || result.ok !== true || !Array.isArray(result.value)) return
            const eligible = new Set()
            for (const entry of result.value) {
              if (entry && typeof entry.provider === 'string' && entry.settingsNs === 'llm-pi-ai') {
                eligible.add(entry.provider)
              }
            }
            setFastProviders(eligible)
          })
          .catch(() => {})
        return () => {
          cancelled = true
        }
      }, [loadFastProviders])

      const formSnapshot = React.useSyncExternalStore(
        React.useCallback((listener) => form.subscribe(listener), [form]),
        React.useCallback(() => form.getSnapshot(), [form]),
      )
      const sessions = sessionsOf(formSnapshot)
      const entry = typeof sessionId === 'string' ? entryFor(sessions, sessionId) : { fast: false, persistent: false }
      const persistent = entry.persistent === true
      const fast = entry.fast === true

      const directory = React.useMemo(() => {
        try {
          return typeof sessionId === 'string' && sessionId.length > 0 && models && typeof models.directoryFor === 'function'
            ? models.directoryFor(sessionId)
            : undefined
        } catch {
          return undefined
        }
      }, [models, sessionId])

      const directorySnapshot = React.useSyncExternalStore(
        React.useCallback((listener) => {
          try {
            return directory && directory.store && typeof directory.store.subscribe === 'function'
              ? directory.store.subscribe(listener)
              : () => {}
          } catch {
            return () => {}
          }
        }, [directory]),
        React.useCallback(() => {
          try {
            return directory && directory.store && typeof directory.store.getSnapshot === 'function'
              ? directory.store.getSnapshot()
              : null
          } catch {
            return null
          }
        }, [directory]),
      )

      React.useEffect(() => {
        try {
          if (directory && typeof directory.load === 'function') {
            const loading = directory.load()
            if (loading && typeof loading.catch === 'function') loading.catch(() => {})
          }
        } catch {
          // ignore directory load failures
        }
      }, [directory])

      const current = directorySnapshot !== null && typeof directorySnapshot === 'object' ? directorySnapshot.current : undefined
      const provider = String(current && current.provider ? current.provider : '')
      const model = String(current && current.model ? current.model : '').toLowerCase()
      const canFast = GPT_FAMILY_RE.test(model) && fastProviders.has(provider)
      const busy = pending !== ''

      function toggle(key) {
        if (busy) return
        setPending(key)
        setError('')
        const patch = key === 'persistent' ? { persistent: !persistent } : { fast: !fast }
        writeSession(form, sessionId, patch)
          .catch((failure) => setError(String(failure && failure.message ? failure.message : failure)))
          .finally(() => setPending(''))
      }

      if (typeof sessionId !== 'string' || sessionId.length === 0) return null

      return h('div', { className: 'gm-bar' },
        h('button', {
          type: 'button',
          className: 'gm-btn gm-persist' + (persistent ? ' is-on' : ''),
          'aria-pressed': persistent ? 'true' : 'false',
          'aria-label': persistent ? '持续模式：已开启' : '持续模式：已关闭',
          title: persistent
            ? '持续模式（模拟）已开启：自动续跑直到任务完成；关闭会暂停自动续跑。由 DSH 目标驱动，不是 OpenAI 的 24 小时持久推理。'
            : '持续模式（模拟）：开启后，下一条消息会创建 DSH 目标并自动续跑直到任务完成。所有模型可用。',
          disabled: busy,
          onClick: () => toggle('persistent'),
        },
          h('span', { className: 'gm-ico', 'aria-hidden': true }, '∞'),
          h('span', { className: 'gm-label' }, '持续'),
        ),
        canFast && h('button', {
          type: 'button',
          className: 'gm-btn gm-fast' + (fast ? ' is-on' : ''),
          'aria-pressed': fast ? 'true' : 'false',
          'aria-label': fast ? '1.5 倍加速：已开启' : '1.5 倍加速：已关闭',
          title: fast
            ? '1.5× 加速已开启：发送快速服务层（Codex 为 service_tier=priority，其余 GPT 路由为 fast），更快生成 token（用量更高）。'
            : '1.5× 加速（GPT）：对支持该能力的 GPT 路由发送快速服务层（Codex 为 priority，其余为 fast）；HTTP 提供商不支持时会自动回退到标准模式。',
          disabled: busy,
          onClick: () => toggle('fast'),
        },
          h('span', { className: 'gm-ico', 'aria-hidden': true }, h(IconBolt, null)),
          h('span', { className: 'gm-label' }, '1.5×'),
        ),
        error !== '' && h('span', { className: 'gm-err', role: 'status', title: error, 'aria-label': '保存失败：' + error }, '!'),
      )
    }

    function apply(ctx) {
      installStyles()
      let form
      try {
        form = ctx.configForms.get(ENTRY_ID)
      } catch {
        form = undefined
      }
      if (form === undefined || form === null) {
        try {
          console.warn('[dsh-gpt-modes] config form unavailable; composer controls are not registered')
        } catch {
          // ignore
        }
        return
      }
      let models
      try {
        models = ctx.modelDirectories
      } catch {
        models = undefined
      }
      let loadFastProviders
      try {
        const remote = ctx.remote
        if (remote && remote.llm && typeof remote.llm.listConfigurableProviders === 'function') {
          loadFastProviders = () => remote.llm.listConfigurableProviders()
        }
      } catch {
        loadFastProviders = undefined
      }
      ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
        name: 'conversation.input.right',
        id: 'gpt-modes',
        order: 46,
        label: () => 'GPT modes',
      }, function SlotComponent(props) {
        return h(ModesBar, { ...props, form, models, loadFastProviders })
      }))
    }

    return {
      apply,
      inject: ['slots', 'configForms', 'modelDirectories', 'remote', 'remote.llm'],
      __internals: { ENTRY_ID, sessionsOf, revisionOf, normalizeSessions, writeSession },
    }
  },
})
