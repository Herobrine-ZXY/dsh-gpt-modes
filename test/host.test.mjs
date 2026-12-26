/**
 * Offline checks for the Host half. Run with `node test/host.test.mjs`.
 * No DSH runtime required: a tiny fake ctx exercises the event contracts.
 */
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import { __internals, apply } from '../index.js'

const { FAST_HEADER, isGptModel, rewriteRequest, objectiveOf, readSessions } = __internals

/* ---------- pure helpers ---------- */
assert.equal(isGptModel('gpt-6.3-astra'), true)
assert.equal(isGptModel('gpt-7-preview'), true, 'future GPT versions must be eligible without a code change')
assert.equal(isGptModel('o3'), true)
assert.equal(isGptModel('chatgpt-4o'), true)
assert.equal(isGptModel('claude-opus-5.5'), false)

const objective = objectiveOf({ role: 'user', content: [{ type: 'text', text: '  build X  ' }, { type: 'image' }] })
assert.equal(objective, 'build X')
assert.match(objectiveOf({ role: 'user', content: [{ type: 'image' }] }), /Continue the user's task/)

const body = JSON.stringify({ model: 'gpt-6.3-astra', input: 'hi', stream: true })
const request = new Request('https://api.openai.com/v1/responses', {
  method: 'POST',
  headers: { [FAST_HEADER]: '1', 'content-type': 'application/json' },
  body,
})
const rewritten = await rewriteRequest(request, undefined)
assert.equal(rewritten.changed, true)
assert.equal(rewritten.headers.has(FAST_HEADER), false)
assert.equal(JSON.parse(rewritten.text).service_tier, 'fast')

const plain = await rewriteRequest('https://tokens-anywhere.com/v1/chat/completions', {
  method: 'POST',
  headers: { [FAST_HEADER]: '1', 'content-type': 'application/json' },
  body,
})
assert.equal(JSON.parse(plain.text).service_tier, 'fast')

assert.equal(await rewriteRequest('https://api.openai.com/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json' }, body }), null)

// The Codex (ChatGPT subscription) catalog names the 1.5x tier `priority`.
const codexStringRewrite = await rewriteRequest('https://chatgpt.com/backend-api/codex/responses', {
  method: 'POST',
  headers: { [FAST_HEADER]: '1', 'content-type': 'application/json' },
  body,
})
assert.equal(codexStringRewrite.changed, true)
assert.equal(JSON.parse(codexStringRewrite.text).service_tier, 'priority')

// Codex SSE requests carry a zstd-compressed body; the wrapper must rewrite it
// without losing the compression the endpoint expects.
const codexCompressed = zlib.zstdCompressSync(Buffer.from(body, 'utf8'))
const codexZstdRewrite = await rewriteRequest('https://chatgpt.com/backend-api/codex/responses', {
  method: 'POST',
  headers: { [FAST_HEADER]: '1', 'content-type': 'application/json', 'content-encoding': 'zstd' },
  body: codexCompressed,
})
assert.equal(codexZstdRewrite.changed, true)
const decodedCodex = JSON.parse(zlib.zstdDecompressSync(codexZstdRewrite.payload).toString('utf8'))
assert.equal(decodedCodex.service_tier, 'priority')
assert.equal(decodedCodex.model, 'gpt-6.3-astra')

const claudeBody = JSON.stringify({ model: 'claude-opus-5.5', input: 'hi' })
const claudeRewrite = await rewriteRequest('https://api.openai.com/v1/responses', {
  method: 'POST',
  headers: { [FAST_HEADER]: '1', 'content-type': 'application/json' },
  body: claudeBody,
})
assert.equal(claudeRewrite.changed, false)
assert.equal(claudeRewrite.headers.has(FAST_HEADER), false)

assert.deepEqual(readSessions({ sessions: [{ sessionId: 's1', fast: true, persistent: true }, { bad: true }] }), [
  { sessionId: 's1', fast: true, persistent: true },
])

/* ---------- apply() with a fake ctx ---------- */
const listeners = new Map()
const cleanups = []
const services = new Map()
const agent = { id: 's1' }
let currentGoal
let created = null
let resumed = null
let paused = null

services.set('agents', { get(id) { return id === 's1' ? agent : undefined } })
services.set('goals', {
  get(a) { return a === agent ? currentGoal : undefined },
  create(a, req) {
    created = { agent: a, req }
    currentGoal = { id: 'goal-1', revision: 1, phase: 'active', activation: 'armed', objective: req.objective, roundsStarted: 0, maxGoalRounds: req.maxGoalRounds }
    return currentGoal
  },
  resume(a, ref) { resumed = { agent: a, ref }; return currentGoal },
  pause(a, ref) { paused = { agent: a, ref }; return currentGoal },
})

const ctx = {
  get(name) { return services.get(name) },
  on(event, handler) {
    const list = listeners.get(event) || []
    list.push(handler)
    listeners.set(event, list)
    return () => {
      const current = listeners.get(event) || []
      listeners.set(event, current.filter((item) => item !== handler))
    }
  },
  effect(setup) {
    const cleanup = setup()
    if (typeof cleanup === 'function') cleanups.push(cleanup)
    return cleanup
  },
  logger: { info() {}, warn() {}, debug() {} },
}
const config = { sessions: [{ sessionId: 's1', fast: true, persistent: true }], maxGoalRounds: 7 }

const realFetch = globalThis.fetch
const realWebSocket = globalThis.WebSocket
const fetchCalls = []
let seenFetch = null
globalThis.fetch = async (input, init) => {
  fetchCalls.push({ input, init })
  seenFetch = { input, init }
  // Simulate a provider that rejects OpenAI's service_tier field.
  if (init && typeof init.body === 'string') {
    try {
      const parsed = JSON.parse(init.body)
      if (parsed.model === 'gpt-fallback-test' && parsed.service_tier === 'fast') {
        return new Response('service_tier is not supported', { status: 400 })
      }
    } catch {
      // non-JSON request bodies are passed through
    }
  }
  return new Response('mock')
}
const mockFetch = globalThis.fetch
class FakeWebSocket {
  constructor(url, options) {
    this.url = url
    this.options = options
    this.sent = []
  }
  send(data) { this.sent.push(data) }
}
globalThis.WebSocket = FakeWebSocket
apply(ctx, config)
const installedFetch = globalThis.fetch
const installedWebSocket = globalThis.WebSocket
const emit = (event, ...args) => (listeners.get(event) || []).forEach((handler) => handler(...args))

// A request without our marker must pass straight through (regression: null
// returned from rewriteRequest used to be destructured and crashed every fetch).
const plainResponse = await globalThis.fetch('https://api.openai.com/v1/responses', { method: 'POST' })
assert.equal(await plainResponse.text(), 'mock')
assert.equal(seenFetch.input, 'https://api.openai.com/v1/responses')

// The marked request is rewritten without leaking the internal header.
const markedResponse = await globalThis.fetch('https://api.openai.com/v1/responses', {
  method: 'POST',
  headers: { [FAST_HEADER]: '1', 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'gpt-6.3-astra', input: 'hi' }),
})
assert.equal(await markedResponse.text(), 'mock')
assert.equal(JSON.parse(seenFetch.init.body).service_tier, 'fast')
assert.equal(new Headers(seenFetch.init.headers).has(FAST_HEADER), false)

// A marked Codex WebSocket frame gets the Codex wire value, and the internal
// marker never reaches the handshake headers.
assert.notEqual(installedWebSocket, FakeWebSocket)
const codexSocket = new globalThis.WebSocket('wss://chatgpt.com/backend-api/codex/responses', {
  headers: { [FAST_HEADER]: '1', authorization: 'Bearer test' },
})
assert.equal(hasOwn(codexSocket.options.headers, FAST_HEADER), false, 'marker header must be stripped')
assert.equal(codexSocket.options.headers.authorization, 'Bearer test')
codexSocket.send(JSON.stringify({ type: 'response.create', model: 'gpt-6.3-astra', input: [] }))
assert.equal(JSON.parse(codexSocket.sent[0]).service_tier, 'priority')

const plainSocket = new globalThis.WebSocket('wss://chatgpt.com/backend-api/codex/responses', {
  headers: { authorization: 'Bearer test' },
})
plainSocket.send(JSON.stringify({ type: 'response.create', model: 'gpt-6.3-astra', input: [] }))
assert.equal(JSON.parse(plainSocket.sent[0]).service_tier, undefined)

let otherSocket = new globalThis.WebSocket('wss://example.com/socket', {
  headers: { [FAST_HEADER]: '1' },
})
otherSocket.send(JSON.stringify({ type: 'response.create', model: 'gpt-6.3-astra', input: [] }))
assert.equal(JSON.parse(otherSocket.sent[0]).service_tier, undefined, 'non-Codex sockets are untouched')

// A provider that rejects service_tier gets one transparent retry without it,
// and that route/model pair is remembered so later requests skip the rejection.
fetchCalls.length = 0
const fallbackInit = {
  method: 'POST',
  headers: { [FAST_HEADER]: '1', 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'gpt-fallback-test', input: 'hi' }),
}
const fallbackFirst = await globalThis.fetch('https://api.openai.com/v1/responses', fallbackInit)
assert.equal(await fallbackFirst.text(), 'mock')
assert.equal(fetchCalls.length, 2, 'fast attempt + fallback attempt')
assert.equal(JSON.parse(fetchCalls[0].init.body).service_tier, 'fast')
assert.equal(JSON.parse(fetchCalls[1].init.body).service_tier, undefined)

fetchCalls.length = 0
const fallbackSecond = await globalThis.fetch('https://api.openai.com/v1/responses', fallbackInit)
assert.equal(await fallbackSecond.text(), 'mock')
assert.equal(fetchCalls.length, 1, 'a known-unsupported route goes straight to the plain request')
assert.equal(JSON.parse(fetchCalls[0].init.body).service_tier, undefined)

emit('agent/inbox/inserted', { agent, message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'do the thing' }] } })
assert.ok(created, 'a goal should be created for a persistent session user message')
assert.equal(created.req.objective, 'do the thing')
assert.equal(created.req.maxGoalRounds, 7)

// A goal-round message (source kind goal) must not create another goal.
created = null
emit('agent/inbox/inserted', { agent, message: { role: 'user', source: { kind: 'goal' }, content: [{ type: 'text', text: '<goal_round>' }] } })
assert.equal(created, null)

// Fast marker only for matching GPT requests in fast sessions.
const headers = new Headers()
const next = () => headers
for (const handler of listeners.get('llm-pi-ai/request-headers') || []) {
  handler({ sessionId: 's1', provider: 'openai', model: 'gpt-6.3-astra' }, headers, next)
}
assert.equal(headers.get(FAST_HEADER), '1')

const headers2 = new Headers()
for (const handler of listeners.get('llm-pi-ai/request-headers') || []) {
  handler({ sessionId: 's1', provider: 'openai', model: 'claude-opus-5.5' }, headers2, next)
}
assert.equal(headers2.has(FAST_HEADER), false)

const headers3 = new Headers()
for (const handler of listeners.get('llm-pi-ai/request-headers') || []) {
  handler({ sessionId: 's1', provider: 'openai', model: 'gpt-6.3-astra', purpose: 'title' }, headers3, next)
}
assert.equal(headers3.has(FAST_HEADER), false)

// Eligibility comes from the GPT family, not from a provider-name allowlist.
// Only adapters that actually invoke our llm-pi-ai marker hook send this event;
// a new provider therefore works without editing the plugin.
const headers4 = new Headers()
for (const handler of listeners.get('llm-pi-ai/request-headers') || []) {
  handler({ sessionId: 's1', provider: 'some-future-provider', model: 'gpt-7-preview' }, headers4, next)
}
assert.equal(headers4.get(FAST_HEADER), '1')

// Toggling persistent off pauses the goal this plugin created and syncs activation.
config.sessions = [{ sessionId: 's1', fast: true, persistent: false }]
emit('loader/volatile-update', ['sessions'])
assert.deepEqual(paused, { agent, ref: { id: 'goal-1', revision: 1 } })

// New config value stops future goal creation.
paused = null
created = null
currentGoal = undefined
emit('agent/inbox/inserted', { agent, message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'again' }] } })
assert.equal(created, null)

assert.notEqual(installedFetch, mockFetch)
// Teardown should restore the global fetch.
for (const cleanup of cleanups) cleanup()
assert.equal(globalThis.fetch, mockFetch)
assert.equal(globalThis.WebSocket, FakeWebSocket)
globalThis.fetch = realFetch
globalThis.WebSocket = realWebSocket

console.log('gpt-modes host checks passed')

function hasOwn(object, key) {
  return object !== null && object !== undefined && Object.prototype.hasOwnProperty.call(object, key)
}
