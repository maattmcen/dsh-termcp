// The exercise, with the hook loaded as a real dsh plugin.
//
// A stub `ctx` stands in for dsh's context, but NOT for its composition: the hook is
// mounted through the host's own `ctx.plugin()`, so what runs is the plugin the config
// declares, and its call goes through the `term` tool the host registered.
//
//   node probe/run.mjs
import { apply } from '../index.mjs'

const EXT = 'zz-probe'
const SESSION = 'probe-inbox'
const HOST = '127.0.0.1'
const PORT = Number(process.env.TERMCP_PORT ?? 18765)

let failures = 0
const assert = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures += 1
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const logged = []
const agents = new Map()
const registered = []

const ctx = {
  logger: {
    info: (t) => { logged.push(t); console.log('   ', t) },
    warn: (t) => { logged.push(t); console.log('    WARN', t) },
  },
  tools: {
    register(def) {
      registered.push(def)
      return () => {}
    },
    // The registry's dispatch, reduced to the two things this exercise needs: look the
    // tool up by name, hand it the arguments, keep the text it returned.
    // The real executor's shape: a batch of tool-call blocks, one result each, and
    // `arguments` arriving as JSON text. A stub that took `{ name, arguments }` would
    // make this probe pass against an API dsh does not have.
    async execute({ calls, signal }) {
      const results = []
      for (const call of calls) {
        const tool = registered.find((t) => t.name === call.name)
        if (!tool) throw new Error(`no tool ${call.name}`)
        const args = JSON.parse(call.arguments)
        const value = await tool.execute(args, { signal, callId: call.id })
        logged.push(value)
        results.push({ callId: call.id, result: { isError: false, value, content: tool.output.render(args, value) } })
      }
      return { results, additionalContexts: [], concluded: false }
    },
  },
  agents: {
    get: (id) => agents.get(id),
    list: () => [...agents.values()],
    // BOTH INBOX VERBS, because they are not the same one: `followup` queues a turn AND
    // wakes the driver, `inject` queues without waking. A scene that names a session gets
    // `followup` — so a stub with only `inject` records nothing and the probe looks like
    // the delivery failed when it did not.
    create: async ({ sessionId, meta }) => {
      const agent = newAgent(sessionId)
      agents.set(sessionId, agent)
      logged.push(`created session ${sessionId}${meta?.cwd ? ` in ${meta.cwd}` : ''}`)
      return { agent, dispose: () => agents.delete(sessionId) }
    },
    resume: async ({ resumeSessionId }) => {
      const agent = newAgent(resumeSessionId)
      agents.set(resumeSessionId, agent)
      return { agent, dispose: () => agents.delete(resumeSessionId) }
    },
  },
  effect(fn) {
    const d = fn()
    this._disposers ??= []
    if (typeof d === 'function') this._disposers.push(d)
    return d
  },
  // Disposing the host closes its MCP child. Without this the process never exits: the
  // stdio pipe keeps the event loop alive.
  async unload() {
    for (const d of (this._disposers ?? []).reverse()) await d?.()
  },
  plugin(mod, cfg) {
    const inner = []
    const child = { ...this, effect: (fn) => { const d = fn(); if (typeof d === 'function') inner.push(d); return d } }
    mod.apply?.(child, cfg)
    return { dispose: () => inner.reverse().forEach((d) => d()) }
  },
  inject: (services, cb) => {
    if (!services.every((s) => ctx[s] !== undefined)) return { dispose: () => {} }
    cb(ctx)
    return { dispose: () => {} }
  },
  get: (n) => (n === 'agents' ? ctx.agents : undefined),
}

await apply(ctx, {
  host: HOST,
  port: PORT,
  scenes: [{ name: EXT, session: SESSION, plugins: [] }],
})

/**
 * Attach a reader to the extension's own endpoint.
 *
 * ORDER, STATED OUT LOUD. termcp starts an extension's reader lazily — only this endpoint
 * creates one — so a peer that speaks before anything has attached has no reader, and its
 * frames are gone. Attaching first is the workaround; whether it should be needed is the
 * question this exercise exists to answer.
 */
/** An agent with both inbox verbs, recording which one each message arrived on. */
function newAgent(id) {
  const agent = { id, injected: [], followedUp: [], inject: (m) => agent.injected.push(m), followup: (m) => agent.followedUp.push(m) }
  return agent
}

// NO ATTACHED READER, ON PURPOSE. An earlier version POSTed to `/ext/<name>/stream` to give
// the extension a client, because `notifications/termcp/ext` was only published from the
// pump that an attachment creates. That is no longer how it works — the frame is published
// where it leaves the stream — and dsh-termcp never attaches to an extension endpoint, so
// a probe that did would be testing a shape this plugin does not use. (It also hangs now:
// the POST answers `initialize` and then keeps the connection open, so awaiting the
// response waits for ever. Reported.)

// The hook, mounted the way the host mounts any scene plugin.
const hook = await import('./hook.mjs')
ctx.plugin(hook, {})

await sleep(8000)

// One backslash per escape is eaten by the template literal, so the regex needs two.
const seen = logged.join('\n')
const handle = seen.match(new RegExp(`${EXT}\\t\\w+\\t(\\S+)`))?.[1]

const delivered = [...agents.values()].flatMap((a) => [...a.injected, ...a.followedUp])
const text = delivered.map((m) => m.content?.map((c) => c.text).join('')).join('\n')

assert(handle !== undefined, 'the hook found the extension by listing extensions')
assert(logged.some((l) => l.includes('the extension answered')), 'the lifecycle call got an answer')
assert(delivered.length > 0, 'the frame came back and reached a session')
assert(text.includes('from the plugin lifecycle'), 'the delivered message is the one the hook caused')
assert(text.includes('notifications/acme/job'), 'the delivered message carries the peer\'s own method')

console.log('\n── the session received ──────────────────────────────────')
console.log(text || '(nothing)')

await ctx.unload()
process.exitCode = failures ? 1 : 0
