/**
 * GPT modes — Host half.
 *
 * Two per-conversation switches, stored in this plugin's Config (`sessions`):
 *
 *  · Fast (1.5×) — OpenAI "fast mode". For GPT-family models, add
 *    `service_tier: "fast"` to the outbound Responses / Chat Completions
 *    request. A `llm-pi-ai/request-headers` waterfall listener marks inference
 *    requests, and a process-wide fetch wrapper applies the body field (pi-ai
 *    already knows `serviceTier`, but the DSH adapter does not expose it; this
 *    avoids forking the bundled adapter).
 *
 *    Which models get the switch is capability-driven rather than a fixed list:
 *    any GPT-family id on an adapter that can carry our marker is eligible,
 *    and if a provider rejects service_tier the wrapper retries without it and
 *    remembers that route/model pair as unsupported. New GPT models therefore
 *    work without a code change.
 *
 *  · Persistent (simulated) — all models. When a user message arrives in a
 *    session with this on, a DSH goal is created from the message objective.
 *    The built-in goal round driver then keeps the agent going until the model
 *    marks the goal complete / blocked / paused (or the round cap is hit).
 *    This is a DSH-native autonomous continuation, not OpenAI's API-level
 *    persistent reasoning (which needs background mode + a hosted clock tool
 *    that the installed pi-ai layer cannot express).
 */
import z from '@deepseek-ai/schemastery'

export const name = 'gpt-modes'
/** Services are looked up lazily with ctx.get so a partial composition still loads. */
export const inject = []

const ENTRY_ID = 'gpt-modes'
const FAST_HEADER = 'x-dsh-gpt-modes-fast'
/**
 * Structural GPT-family match. Deliberately not a version list: a new GPT
 * release is eligible as soon as it appears. The client only offers the switch
 * for providers whose adapter can carry our marker, and the fetch wrapper
 * falls back automatically when a provider rejects service_tier.
 */
const GPT_FAMILY_RE = /^(?:gpt|chatgpt|o\d)(?:[-._]|$)/i
const MAX_OBJECTIVE_CHARS = 16000
const DEFAULT_MAX_GOAL_ROUNDS = 64

/** Config form entry. `sessions` is volatile so the picker rewrites it atomically. */
export const Config = z.object({
  sessions: z
    .array(
      z.object({
        sessionId: z.string().required(),
        fast: z.boolean().default(false),
        persistent: z.boolean().default(false),
      }),
    )
    .default([])
    .volatile(),
  maxGoalRounds: z.natural().min(1).default(DEFAULT_MAX_GOAL_ROUNDS),
})

/** Read a Config field the loader may hand over as a live volatile reference. */
function unwrap(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') return value.get()
  return value
}

/** Normalize the config `sessions` array. Tolerates stale/partial entries. */
function readSessions(config) {
  const raw = unwrap(config === undefined || config === null ? undefined : config.sessions)
  if (!Array.isArray(raw)) return []
  const out = []
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object' || typeof entry.sessionId !== 'string') continue
    out.push({
      sessionId: entry.sessionId,
      fast: entry.fast === true,
      persistent: entry.persistent === true,
    })
  }
  return out
}

function sessionIdOf(agent) {
  if (agent === null || agent === undefined) return ''
  if (typeof agent.id === 'string' && agent.id.length > 0) return agent.id
  const session = agent.session
  if (session !== null && session !== undefined) {
    if (typeof session.id === 'string') return session.id
    if (session.header && typeof session.header.id === 'string') return session.header.id
  }
  return ''
}

/** Concatenate the text blocks of a user message; image/file blocks are skipped. */
function objectiveOf(message) {
  const content = message === null || message === undefined ? undefined : message.content
  let text = ''
  if (typeof content === 'string') text = content
  else if (Array.isArray(content)) {
    text = content
      .filter((block) => block !== null && block !== undefined && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n\n')
  }
  text = text.trim()
  if (text.length === 0) {
    // Attachment-only prompts still deserve a goal; the images/files are in history.
    return 'Continue the user\'s task in this conversation, using the attached images/files in the history.'
  }
  return text.length > MAX_OBJECTIVE_CHARS ? text.slice(0, MAX_OBJECTIVE_CHARS) : text
}

function emitLog(ctx, level, message) {
  try {
    const logger = ctx === undefined || ctx === null ? undefined : ctx.logger
    if (logger === undefined || logger === null) return
    const sink = typeof logger[level] === 'function' ? logger[level] : logger.info
    if (typeof sink === 'function') sink.call(logger, `gpt-modes: ${message}`)
  } catch {
    // logging is best effort
  }
}

/* ------------------------------------------------------------------ */
/* Fetch patch: apply service_tier=fast from our request marker header  */
/* ------------------------------------------------------------------ */

const HUB_KEY = Symbol.for('dsh-gpt-modes.fetch-hub')

function isGptModel(model) {
  return typeof model === 'string' && GPT_FAMILY_RE.test(model)
}

/**
 * Fast-mode wire value. The Codex (ChatGPT subscription) catalog names the
 * 1.5× tier `priority`; the public OpenAI API accepts `priority` and the
 * `fast` alias alike. Non-Codex routes keep the previous `fast` value.
 */
const CODEX_FAST_TIER = 'priority'
const CODEX_RESPONSES_RE = /\/backend-api\/codex\/responses(?:\?|#|$)/i
const CODEX_SOCKET_RE = /^(?:wss?|https?):\/\/[^/]*chatgpt\.com\/backend-api\/codex\/responses(?:[?#]|$)/i
const ZSTD_LEVEL = 3
const WS_HUB_KEY = Symbol.for('dsh-gpt-modes.ws-hub')

function serviceTierForUrl(url) {
  return CODEX_RESPONSES_RE.test(String(url ?? '')) ? CODEX_FAST_TIER : 'fast'
}

function loadNodeZlib() {
  try {
    if (typeof process !== 'undefined' && typeof process.getBuiltinModule === 'function') {
      return process.getBuiltinModule('node:zlib')
    }
  } catch {
    // zstd is optional; without it the compressed-body path is left untouched
  }
  return undefined
}

function hasZstdBody(headers) {
  const value = headers.get('content-encoding')
  return typeof value === 'string' && /(?:^|,)\s*zstd\s*(?:,|$)/i.test(value)
}

function bodyBytes(body) {
  if (body === null || body === undefined) return undefined
  if (body instanceof Uint8Array) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
  if (body instanceof ArrayBuffer) return new Uint8Array(body)
  if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
  }
  return undefined
}

function decodeZstd(bytes) {
  const zlib = loadNodeZlib()
  if (zlib === undefined || typeof zlib.zstdDecompressSync !== 'function') return undefined
  try {
    return zlib.zstdDecompressSync(bytes).toString('utf8')
  } catch {
    return undefined
  }
}

function encodeZstd(text) {
  const zlib = loadNodeZlib()
  if (zlib === undefined || typeof zlib.zstdCompressSync !== 'function') return undefined
  try {
    return new Uint8Array(zlib.zstdCompressSync(Buffer.from(text, 'utf8'), {
      params: { [zlib.constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL },
    }))
  } catch {
    return undefined
  }
}

function hasFastMarker(headers) {
  try {
    if (typeof Headers !== 'undefined' && headers instanceof Headers) return headers.has(FAST_HEADER)
    if (headers !== null && typeof headers === 'object') {
      for (const key of Object.keys(headers)) {
        if (String(key).toLowerCase() === FAST_HEADER) return true
      }
    }
  } catch {
    // ignore malformed header containers
  }
  return false
}

function stripFastMarker(headers) {
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    const copy = new Headers(headers)
    copy.delete(FAST_HEADER)
    return copy
  }
  if (headers !== null && typeof headers === 'object') {
    const copy = {}
    for (const [key, value] of Object.entries(headers)) {
      if (String(key).toLowerCase() !== FAST_HEADER) copy[key] = value
    }
    return copy
  }
  return headers
}

function patchInitHeaders(input, init) {
  const isRequest = typeof Request !== 'undefined' && input instanceof Request
  const headers = isRequest ? new Headers(input.headers) : new Headers(init && init.headers ? init.headers : undefined)
  return { isRequest, headers }
}

async function rewriteRequest(input, init) {
  const isRequest = typeof Request !== 'undefined' && input instanceof Request
  const sourceHeaders = isRequest ? input.headers : init && init.headers ? init.headers : undefined
  const headers = new Headers(sourceHeaders)
  if (!headers.has(FAST_HEADER)) return null
  headers.delete(FAST_HEADER)

  const url = isRequest ? input.url : String(input && input.url ? input.url : input)
  const method = String((isRequest ? input.method : init && init.method) || 'GET').toUpperCase()
  // Retain the marker header only for a request we can use; otherwise strip it.
  if (method !== 'POST' || !/\/(?:responses|chat\/completions)(?:\?|$)/.test(url)) {
    return { isRequest, url, changed: false, headers }
  }

  let rawText
  let rawBytes
  const zstd = hasZstdBody(headers)
  if (isRequest) {
    try {
      if (zstd) rawBytes = new Uint8Array(await input.clone().arrayBuffer())
      else rawText = await input.clone().text()
    } catch {
      rawText = undefined
      rawBytes = undefined
    }
  } else if (init) {
    if (typeof init.body === 'string') rawText = init.body
    else if (zstd) rawBytes = bodyBytes(init.body)
  }

  let body
  let rawBody = rawText
  if (rawText !== undefined) {
    try {
      body = JSON.parse(rawText)
    } catch {
      body = undefined
    }
  } else if (rawBytes !== undefined) {
    const decoded = decodeZstd(rawBytes)
    if (decoded !== undefined) {
      rawBody = decoded
      try {
        body = JSON.parse(decoded)
      } catch {
        body = undefined
      }
    }
  }
  if (body === null || typeof body !== 'object' || !isGptModel(body.model)) {
    return { isRequest, url, changed: false, headers }
  }
  if (body.service_tier !== undefined) {
    return { isRequest, url, changed: false, headers }
  }

  body.service_tier = serviceTierForUrl(url)
  const text = JSON.stringify(body)
  headers.delete('content-length')
  if (rawBytes !== undefined) {
    const payload = encodeZstd(text)
    if (payload === undefined) return { isRequest, url, changed: false, headers }
    return {
      isRequest,
      url,
      changed: true,
      headers,
      payload,
      originalPayload: rawBytes,
      model: String(body.model),
      tier: body.service_tier,
    }
  }
  return {
    isRequest,
    url,
    changed: true,
    headers,
    text,
    originalText: rawBody,
    model: String(body.model),
    tier: body.service_tier,
  }
}

function acquireFetchPatch(logOnce) {
  const g = globalThis
  let hub = g[HUB_KEY]
  if (hub === undefined || hub === null) {
    hub = { users: 0, original: undefined, wrapper: undefined, unsupported: new Set(), injected: new Set() }
    g[HUB_KEY] = hub
  }
  if (!(hub.unsupported instanceof Set)) hub.unsupported = new Set()
  if (!(hub.injected instanceof Set)) hub.injected = new Set()
  const unsupported = hub.unsupported
  const injected = hub.injected
  const users = hub.users
  if (users === 0) {
    const original = g.fetch
    hub.original = original
    hub.wrapper = async function dshGptModesFetch(input, init) {
      let rewritten
      try {
        rewritten = await rewriteRequest(input, init)
      } catch {
        rewritten = undefined
      }
      if (rewritten === undefined || rewritten === null) return original.call(this, input, init)

      const { isRequest, url, changed, headers, text, payload, originalText, originalPayload, model, tier } = rewritten
      const send = (bodyValue) => {
        if (isRequest) {
          const nextInit = { headers }
          if (bodyValue !== undefined) nextInit.body = bodyValue
          return original.call(this, new Request(input, nextInit))
        }
        const nextInit = { ...(init || {}), headers }
        if (bodyValue !== undefined) nextInit.body = bodyValue
        return original.call(this, input, nextInit)
      }

      if (!changed) return send(undefined)

      const hasPayload = payload !== undefined
      const fastBody = hasPayload ? payload : text
      const originalBody = hasPayload ? originalPayload : originalText
      // Key a learned rejection by endpoint + model. If this route already
      // rejected service_tier, don't pay for the failed attempt again.
      const key = `${String(url).split('?')[0]} ${String(model).toLowerCase()}`
      if (unsupported.has(key)) return send(originalBody)
      if (!injected.has(key)) {
        injected.add(key)
        if (typeof logOnce === 'function') {
          try {
            logOnce(`fast mode: service_tier=${String(tier)} injected into ${String(url).split('?')[0]} for ${String(model)}`)
          } catch {
            // ignore logging failures
          }
        }
      }

      const first = await send(fastBody)
      if (first.ok || ![400, 404, 422].includes(first.status)) return first

      // The provider may not know service_tier. Retry the same request without
      // it; only remember the rejection when that fallback actually succeeds,
      // so an unrelated 4xx doesn't permanently disable fast mode for a route.
      try {
        await first.body?.cancel?.()
      } catch {
        // best effort
      }
      const second = await send(originalBody)
      if (second.ok) {
        unsupported.add(key)
        if (typeof logOnce === 'function') {
          try {
            logOnce(`service_tier=${String(tier)} rejected by ${key}; using standard mode for this route`)
          } catch {
            // ignore logging failures
          }
        }
      }
      return second
    }
    g.fetch = hub.wrapper
  }
  hub.users += 1
  let released = false
  return () => {
    if (released) return
    released = true
    hub.users -= 1
    if (hub.users <= 0) {
      hub.users = 0
      if (g.fetch === hub.wrapper) g.fetch = hub.original
      hub.wrapper = undefined
    }
  }
}

/**
 * pi-ai's openai-codex transport sends its request body over a WebSocket
 * (`response.create` frames) and never goes through fetch. Wrap the global
 * WebSocket constructor while this plugin is mounted so marked Codex
 * handshakes get `service_tier: "priority"` injected into their JSON frames.
 * All other sockets pass through unchanged.
 */
function acquireWebSocketPatch(logOnce) {
  const g = globalThis
  let hub = g[WS_HUB_KEY]
  if (hub === undefined || hub === null) {
    hub = { users: 0, original: undefined, patched: undefined }
    g[WS_HUB_KEY] = hub
  }
  const users = hub.users
  if (users === 0 && typeof g.WebSocket === 'function') {
    const Original = g.WebSocket
    const injected = new Set()
    const WS_FAST = Symbol('dsh-gpt-modes.ws-fast')
    const Patched = class DshGptModesWebSocket extends Original {
      constructor(...args) {
        let fast = false
        try {
          const target = args[1]
          if (target !== null && typeof target === 'object' && !Array.isArray(target) && hasFastMarker(target.headers)) {
            fast = CODEX_SOCKET_RE.test(String(args[0] === undefined ? '' : args[0]))
            if (fast) args[1] = { ...target, headers: stripFastMarker(target.headers) }
          }
        } catch {
          fast = false
        }
        super(...args)
        if (fast) this[WS_FAST] = true
      }

      send(data) {
        if (this[WS_FAST] === true && typeof data === 'string') {
          try {
            const body = JSON.parse(data)
            if (body !== null && typeof body === 'object' && body.type === 'response.create'
              && isGptModel(body.model) && body.service_tier === undefined) {
              body.service_tier = CODEX_FAST_TIER
              data = JSON.stringify(body)
              const key = `ws ${String(body.model).toLowerCase()}`
              if (!injected.has(key)) {
                injected.add(key)
                if (typeof logOnce === 'function') {
                  try {
                    logOnce(`fast mode: service_tier=${CODEX_FAST_TIER} injected into the Codex WebSocket request for ${String(body.model)}`)
                  } catch {
                    // ignore logging failures
                  }
                }
              }
            }
          } catch {
            // non-JSON frames pass through unchanged
          }
        }
        return super.send(data)
      }
    }
    hub.original = Original
    hub.patched = Patched
    g.WebSocket = Patched
  }
  hub.users += 1
  let released = false
  return () => {
    if (released) return
    released = true
    hub.users -= 1
    if (hub.users <= 0) {
      hub.users = 0
      if (hub.original !== undefined && g.WebSocket === hub.patched) g.WebSocket = hub.original
      hub.original = undefined
      hub.patched = undefined
    }
  }
}

/* ------------------------------------------------------------------ */
/* Plugin                                                              */
/* ------------------------------------------------------------------ */

export function apply(ctx, config = {}) {
  const read = () => readSessions(config)
  const sessionOf = (sessionId) => read().find((entry) => entry.sessionId === sessionId)

  /** Goals this plugin instance created, so it only pauses its own work. */
  const ours = new Map()
  /** Previous `persistent` flag per session, for reconciliation on config writes. */
  const previous = new Map(read().map((entry) => [entry.sessionId, entry.persistent]))

  const goals = () => {
    try {
      return typeof ctx.get === 'function' ? ctx.get('goals') : undefined
    } catch {
      return undefined
    }
  }
  const agents = () => {
    try {
      return typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    } catch {
      return undefined
    }
  }
  const goalRefOf = (goal) => ({ id: goal.id, revision: goal.revision })

  /** Pause a goal created by this plugin when its session's toggle turns off/plugin unloads. */
  function pauseOurs(sessionId, reason) {
    const goalId = ours.get(sessionId)
    if (goalId === undefined) return
    ours.delete(sessionId)
    try {
      const service = goals()
      const registry = agents()
      const agent = registry && typeof registry.get === 'function' ? registry.get(sessionId) : undefined
      if (service === undefined || agent === undefined) return
      const goal = service.get(agent)
      if (goal === undefined || goal === null) return
      if (String(goal.id) !== String(goalId)) return
      if (goal.phase === 'active') {
        service.pause(agent, goalRefOf(goal))
        emitLog(ctx, 'info', `persistent off / unload (${reason}): paused goal for ${sessionId}`)
      }
    } catch (error) {
      emitLog(ctx, 'warn', `could not pause goal for ${sessionId}: ${String(error && error.message ? error.message : error)}`)
    }
  }

  function reconcileConfig() {
    const next = new Map(read().map((entry) => [entry.sessionId, entry.persistent]))
    for (const [sessionId, wasOn] of previous) {
      if (wasOn && next.get(sessionId) !== true) pauseOurs(sessionId, 'toggle off')
    }
    previous.clear()
    for (const [sessionId, on] of next) previous.set(sessionId, on)
  }

  function onUserMessage(event) {
    const agent = event && event.agent
    const message = event && event.message
    if (agent === undefined || message === undefined || message === null) return
    if (message.role !== 'user') return
    if (message.source === undefined || message.source === null || message.source.kind !== 'user') return

    const sessionId = sessionIdOf(agent)
    if (sessionId.length === 0) return
    const entry = sessionOf(sessionId)
    if (entry === undefined || !entry.persistent) return

    const service = goals()
    const registry = agents()
    if (service === undefined || registry === undefined) {
      emitLog(ctx, 'warn', 'persistent is on but the DSH goal stack is not mounted; nothing to continue with')
      return
    }
    // The goal service only accepts its own live agent instance.
    const live = typeof registry.get === 'function' ? registry.get(sessionId) : undefined
    if (live === undefined || live !== agent) return

    let current
    try {
      current = service.get(agent)
    } catch {
      return
    }
    if (current !== undefined && current !== null) {
      if (current.phase === 'complete') {
        // A finished goal can be replaced with the new task.
      } else if (current.phase === 'active') {
        if (current.activation === 'disarmed') {
          try {
            service.resume(agent, goalRefOf(current))
            emitLog(ctx, 'info', `re-armed existing goal for ${sessionId}`)
          } catch {
            // leave it; the user can run /goal resume
          }
        }
        return
      } else {
        // paused / blocked: respect the user's (or blocker's) stop.
        return
      }
    }

    const objective = objectiveOf(message)
    const configured = Number(unwrap(config === undefined || config === null ? undefined : config.maxGoalRounds))
    const maxGoalRounds = Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : DEFAULT_MAX_GOAL_ROUNDS
    try {
      const created = service.create(agent, { objective, maxGoalRounds })
      ours.set(sessionId, String(created.id))
      emitLog(ctx, 'info', `created goal for persistent session ${sessionId} (rounds ${maxGoalRounds})`)
    } catch (error) {
      emitLog(ctx, 'warn', `could not create goal for ${sessionId}: ${String(error && error.message ? error.message : error)}`)
    }
  }

  function onRequestHeaders(request, headers, next) {
    try {
      if (request !== null && request !== undefined && request.purpose === undefined) {
        const sessionId = String(request.sessionId === undefined ? '' : request.sessionId)
        if (sessionId.length > 0) {
          const entry = sessionOf(sessionId)
          const model = String(request.model === undefined ? '' : request.model)
          if (entry !== undefined && entry.fast && GPT_FAMILY_RE.test(model)) {
            headers.set(FAST_HEADER, '1')
          }
        }
      }
    } catch {
      // never break an inference request because of a header marker
    }
    return next()
  }

  const logFast = (message) => emitLog(ctx, 'info', message)
  const releaseFetch = acquireFetchPatch(logFast)
  const releaseWebSocket = acquireWebSocketPatch(logFast)
  emitLog(ctx, 'info', 'gpt-modes: fast-mode patch ready (fetch + WebSocket; Codex tier=priority)')

  try {
    const offInserted = ctx.on('agent/inbox/inserted', onUserMessage)
    ctx.effect(() => () => {
      try {
        if (typeof offInserted === 'function') offInserted()
      } catch {
        // ignore
      }
    }, 'gpt-modes: user message listener')
  } catch (error) {
    emitLog(ctx, 'warn', `cannot listen for user messages: ${String(error && error.message ? error.message : error)}`)
  }

  try {
    const offHeaders = ctx.on('llm-pi-ai/request-headers', onRequestHeaders)
    ctx.effect(() => () => {
      try {
        if (typeof offHeaders === 'function') offHeaders()
      } catch {
        // ignore
      }
    }, 'gpt-modes: request headers')
  } catch (error) {
    emitLog(ctx, 'warn', `cannot listen for llm-pi-ai/request-headers: ${String(error && error.message ? error.message : error)}`)
  }

  try {
    const offConfig = ctx.on('loader/volatile-update', () => {
      try {
        reconcileConfig()
      } catch {
        // ignore
      }
    })
    ctx.effect(() => () => {
      try {
        if (typeof offConfig === 'function') offConfig()
      } catch {
        // ignore
      }
    }, 'gpt-modes: config reconciliation')
  } catch (error) {
    emitLog(ctx, 'warn', `cannot listen for config updates: ${String(error && error.message ? error.message : error)}`)
  }

  try {
    ctx.effect(() => () => {
      for (const sessionId of [...ours.keys()]) pauseOurs(sessionId, 'plugin unload')
      try {
        releaseFetch()
      } catch {
        // ignore
      }
      try {
        releaseWebSocket()
      } catch {
        // ignore
      }
    }, 'gpt-modes: teardown')
  } catch {
    // The fetch/WebSocket patches stay for this process if effect registration is unavailable.
  }
}

/** Test seam: pure helpers used by offline checks. */
export const __internals = {
  ENTRY_ID,
  FAST_HEADER,
  GPT_FAMILY_RE,
  isGptModel,
  readSessions,
  objectiveOf,
  sessionIdOf,
  rewriteRequest,
  patchInitHeaders,
  acquireFetchPatch,
  acquireWebSocketPatch,
  serviceTierForUrl,
  CODEX_FAST_TIER,
}
