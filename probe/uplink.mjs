// The whole uplink, with a real daemon and a stubbed harness.
//
// WHAT IS REAL HERE: the termcp daemon, the MCP client and its handshake, the
// subscription, the frame termcp sends, `routeNotification`, `sceneFor`, and the
// router's live/resume/create decision. WHAT IS STUBBED: dsh's `ctx` — because the
// question is "does a frame the extension speaks reach a named session", and the agent
// on the other end of `inject` is the part that needs a model.
//
//   node probe/uplink.mjs
//
// The extension `zz-probe` must exist (see probe/peer.mjs and probe/setup.sh); this
// script starts the tool call that makes it speak.
import { apply } from '../index.mjs'

const HOST = '127.0.0.1'
const PORT = 18765
const EXT = 'zz-probe'
const SESSION = 'probe-inbox'

const inbox = []
let failures = 0
const assert = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures += 1
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** A dsh context: the five calls the host half makes, and nothing else. */
function stubCtx() {
  const disposers = []
  const agents = new Map()
  const ctx = {
    logged: [],
    registered: [],
    created: [],
    logger: { info: (t) => ctx.logged.push(t), warn: (t) => { ctx.logged.push(`WARN ${t}`); console.error('   warn:', t) } },
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
      return d
    },
    tools: {
      register(def) {
        ctx.registered.push(def)
        return () => {}
      },
    },
    // The session that should receive the event, standing in for a live agent.
    agents: {
      get: (id) => agents.get(id),
      list: () => [...agents.values()],
      create: async ({ sessionId }) => {
        ctx.created.push(sessionId)
        const agent = { id: sessionId, injected: [], inject: (m) => agent.injected.push(m) }
        agents.set(sessionId, agent)
        return { agent, dispose: () => agents.delete(sessionId) }
      },
      resume: async ({ resumeSessionId }) => {
        ctx.created.push(`resume:${resumeSessionId}`)
        const agent = { id: resumeSessionId, injected: [], inject: (m) => agent.injected.push(m) }
        agents.set(resumeSessionId, agent)
        return { agent, dispose: () => agents.delete(resumeSessionId) }
      },
    },
    get: (name) => (name === 'agents' ? ctx.agents : undefined),
    inject: (services, cb) => {
      if (!services.every((s) => ctx[s] !== undefined)) return { dispose: () => {} }
      cb(ctx)
      return { dispose: () => {} }
    },
    async unload() {
      for (const d of disposers.reverse()) await d?.()
    },
  }
  return ctx
}

/** Make the extension speak: one tool call on its stdio MCP channel. */
async function speak(why) {
  const res = await fetch(`http://${HOST}:${PORT}/api/term`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cmd: `ls ext --all` }),
  })
  const { body } = await res.json()
  const handle = body.match(new RegExp(`${EXT}\\t\\w+\\t(\\S+)`))?.[1]
  if (!handle) throw new Error(`no handle for ${EXT} in:\n${body}`)

  const call = await fetch(`http://${HOST}:${PORT}/api/term`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // THE ARGUMENTS TRAVEL AS DATA, beside the cmd. Writing them into the line is refused
    // by this build: `{"note": "x"}` splits into two words at the space after the colon.
    body: JSON.stringify({ cmd: `call ${handle} ping`, args: [{ note: why }] }),
  })
  return (await call.json()).body
}

const ctx = stubCtx()
await apply(ctx, {
  host: HOST,
  port: PORT,
  // One scene: this ext, delivered to this session. `plugins: []` because the uplink is
  // what is being walked, not the mount loop.
  scenes: [{ name: EXT, session: SESSION, plugins: [] }],
})

assert(ctx.registered.some((t) => t.name === 'term'), 'the term tool is registered')

// The pump must exist for the ext to have a reader at all (see the report: this is the
// gap — a tool-only client never creates one). One GET-ish handshake is enough.
await fetch(`http://${HOST}:${PORT}/ext/${EXT}/stream`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '0' } },
  }),
})

await sleep(2500) // subscribe lands
const said = await speak('from the dsh lifecycle')
assert(said.includes('pong'), `the extension answered the tool call (${said.slice(0, 40)})`)

await sleep(2500) // the notification travels
const got = ctx.created.includes(SESSION)
assert(got, `the scene's session was brought up (${ctx.created.join() || 'nothing'})`)

const delivered = [...(ctx.agents.list?.() ?? [])].flatMap((a) => a.injected ?? [])
const text = delivered.map((m) => m.content?.map((c) => c.text).join('')).join('\n')
assert(delivered.length > 0, 'the event was delivered into a session')
assert(text.includes('notifications/acme/job'), 'the delivered message carries the peer\'s own method')
assert(text.includes('from the dsh lifecycle'), 'the delivered message carries the payload')
assert(delivered[0]?.source?.kind === 'termcp', 'the message is attributed to termcp, not to the user')

console.log('\n── what the session received ─────────────────────────────')
console.log(text || '(nothing)')
console.log('\n── host log ──────────────────────────────────────────────')
for (const line of ctx.logged) console.log(line)

await ctx.unload()
process.exitCode = failures ? 1 : 0
