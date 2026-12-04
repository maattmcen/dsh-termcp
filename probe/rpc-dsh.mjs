// The dsh side of the RPC wire, as a termcp extension.
//
// In the real deployment this is dsh itself: the plugin host calls back into it for the
// services that live in the harness process and not in the host — `agents`, `session`,
// `systemPrompt`. Here it is a stand-in so the round trip can be measured without booting
// a second harness.
//
// IT SPEAKS UNPROMPTED TOO. `agents.create` emits an event, because that is the shape of
// the real thing: a plugin asks dsh to make a session, and every other participant that
// cared about sessions hears about it. A bridge that only carries request/response would
// have to poll for that.
import { createInterface } from 'node:readline'

const NAME = process.env.RPC_DSH_NAME ?? 'zz-dsh'
let seq = 0

const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`)
const note = (method, params) => send({ jsonrpc: '2.0', method, params })
const log = (line) => process.stderr.write(`[${NAME}] ${line}\n`)

/** The services this stand-in offers. The names are dsh's, so the calls read as real. */
const sessions = new Map()

const METHODS = {
  'agents.create': async ([sessionId, meta]) => {
    if (sessions.has(sessionId)) throw new Error(`session ${sessionId} already exists`)
    sessions.set(sessionId, { cwd: meta?.cwd ?? null })
    seq += 1
    note('notifications/dsh/event', { seq, why: 'session created', sessionId, cwd: meta?.cwd ?? null })
    log(`created ${sessionId}`)
    return { sessionId, cwd: meta?.cwd ?? null }
  },
  'agents.followup': async ([sessionId, text]) => {
    if (!sessions.has(sessionId)) throw new Error(`no session ${sessionId}`)
    seq += 1
    note('notifications/dsh/event', { seq, why: 'followup delivered', sessionId, text })
    return { delivered: true, sessionId }
  },
  'agents.list': async () => ({ sessions: [...sessions.keys()] }),
  'session.missing': undefined,
}

const TOOL = {
  name: '_dsh',
  description: 'Call one dsh service method. Success returns JSON; failure returns isError.',
  inputSchema: {
    type: 'object',
    properties: {
      service: { type: 'string' },
      method: { type: 'string' },
      args: { type: 'array' },
    },
    required: ['service', 'method'],
  },
}

const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const replyError = (id, message) => send({ jsonrpc: '2.0', id, error: { code: -32000, message } })

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  let frame
  try {
    frame = JSON.parse(line)
  } catch {
    log(`not JSON: ${line.slice(0, 120)}`)
    return
  }
  void (async () => {
    const { id, method, params } = frame
    try {
      if (method === 'initialize') {
        reply(id, {
          protocolVersion: params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: NAME, version: '0' },
          instructions: 'This process stands in for dsh. It answers _dsh {service, method, args}.',
        })
      } else if (method === 'notifications/initialized') {
        log('channel came up')
      } else if (method === 'tools/list') {
        reply(id, { tools: [TOOL] })
      } else if (method === 'tools/call') {
        if (params?.name !== TOOL.name) throw new Error(`no tool ${String(params?.name)}`)
        const a = params.arguments ?? {}
        const key = `${String(a.service ?? '')}.${String(a.method ?? '')}`
        const fn = METHODS[key]
        if (typeof fn !== 'function') throw new Error(`_dsh: ${key} is not on the method table`)
        reply(id, { content: [{ type: 'text', text: JSON.stringify(await fn(Array.isArray(a.args) ? a.args : [])) }], isError: false })
      } else if (method === 'ping') {
        reply(id, {})
      } else if (id !== undefined) {
        replyError(id, `no method ${String(method)}`)
      }
    } catch (err) {
      const message = String(err?.message ?? err)
      log(`failed: ${message}`)
      if (method === 'tools/call') reply(id, { content: [{ type: 'text', text: message }], isError: true })
      else if (id !== undefined) replyError(id, message)
    }
  })()
})
