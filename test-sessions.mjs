// The router check: a message reaches a named session whether it is running, on
// disk, or absent — and absent is a policy choice, not a default.
//
// `agents` and `sessionPersistence` are stubbed, because the interesting behaviour
// is the ORDER of the three steps and the ownership rule, not dsh's own persistence.
import { createRouter } from './sessions.mjs'

let failed = false
const assert = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failed = true
}

const message = { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'termcp' } }

/** A registry that records what was asked of it. */
/**
 * One agent with both inbox verbs, recording which one was used.
 *
 * THEY ARE NOT INTERCHANGEABLE, which is why the stub keeps them apart: `followup`
 * queues a turn AND wakes the driver, `inject` queues without waking. A test that
 * accepted either would not notice the difference between "the session answers" and
 * "the message waits until something else wakes it".
 */
function stubAgent() {
  return {
    injected: [],
    followedUp: [],
    inject(m) { this.injected.push(m) },
    followup(m) { this.followedUp.push(m) },
  }
}

function stubAgents({ live = {}, persisted = [], failResume = false } = {}) {
  const calls = []
  const agents = {
    calls,
    live,
    get(id) {
      const agent = live[id]
      if (agent) calls.push(`get:${id}:hit`)
      return agent
    },
    async resume({ resumeSessionId }) {
      calls.push(`resume:${resumeSessionId}`)
      if (failResume) throw new Error('corrupt')
      const agent = stubAgent()
      live[resumeSessionId] = agent
      return { agent, dispose: async () => calls.push(`dispose:${resumeSessionId}`) }
    },
    async create({ sessionId, meta }) {
      calls.push(`create:${sessionId}${meta?.cwd ? `@${meta.cwd}` : ''}`)
      const agent = stubAgent()
      live[sessionId] = agent
      return { agent, dispose: async () => calls.push(`dispose:${sessionId}`) }
    },
    list: () => Object.values(agents.live ?? {}),
  }
  return { agents, calls, persisted }
}

// ── 1. live: delivered, nothing created ──────────────────────────────────────
{
  const { agents, calls } = stubAgents({ live: { s1: stubAgent() } })
  const router = createRouter({ agents, persistence: { async stat() { return {} } } })
  const how = await router.deliver('s1', message)
  assert(how === 'live', 'a live session answers "live"')
  assert(agents.live.s1.followedUp.length === 1, 'the message landed, and woke the session')
  assert(!calls.some((c) => c.startsWith('resume') || c.startsWith('create')), 'nothing was created or resumed')
  assert(router.ownedIds().length === 0, 'a live session is not owned by the router')
  router.dispose()
  assert(!calls.some((c) => c.startsWith('dispose')), 'dispose does not touch a session it did not make')
}

// ── 2. on disk: resumed, not duplicated ──────────────────────────────────────
{
  const { agents, calls } = stubAgents({ persisted: ['s2'] })
  const router = createRouter({ agents, persistence: { async stat(id) { return id === 's2' ? { id } : undefined } } })
  const how = await router.deliver('s2', message)
  assert(how === 'resumed', 'a persisted session is resumed, not recreated')
  assert(calls.includes('resume:s2') && !calls.some((c) => c.startsWith('create')), 'resume was the only creation call')
  assert(agents.live.s2.followedUp.length === 1, 'the message landed')
  router.dispose()
  assert(calls.includes('dispose:s2'), 'the router disposes a session it resumed')
}

// ── 3. absent: created, with the scene's cwd ─────────────────────────────────
{
  const { agents, calls } = stubAgents()
  const router = createRouter({ agents, persistence: { async stat() { return undefined } } })
  const how = await router.deliver('s3', message, { cwd: 'D:/work' })
  assert(how === 'created', 'an absent session is created')
  assert(calls.includes('create:s3@D:/work'), 'the scene cwd reaches the session')
  assert(agents.live.s3.followedUp.length === 1, 'the message landed')
}

// ── 4. absent + create:false → skipped, never spawned ────────────────────────
{
  const { agents, calls } = stubAgents()
  const router = createRouter({ agents, persistence: { async stat() { return undefined } } })
  const how = await router.deliver('s4', message, { create: false })
  assert(how === 'skipped', 'a scene that forbids creation skips instead of spawning')
  assert(!calls.some((c) => c.startsWith('create')), 'no session was created')
}

// ── 5. a failing resume falls back to create when allowed ────────────────────
{
  const { agents, calls } = stubAgents({ failResume: true })
  const router = createRouter({ agents, persistence: { async stat() { return { id: 's5' } } } })
  const how = await router.deliver('s5', message)
  assert(how === 'created', 'a corrupt log falls back to a fresh session')
  // The create now carries a cwd, so the call is `create:s5@<cwd>` — compare by prefix.
  assert(calls.some((c) => c.startsWith('resume:s5')) && calls.some((c) => c.startsWith('create:s5')), 'both steps were attempted')
}

// ── 6. two events for one absent session create it once ──────────────────────
{
  const { agents, calls } = stubAgents()
  const router = createRouter({ agents, persistence: { async stat() { return undefined } } })
  await Promise.all([router.deliver('s6', message), router.deliver('s6', message)])
  assert(calls.filter((c) => c.startsWith('create') && c.startsWith('create:s6')).length === 1, 'concurrent deliveries create one session')
  assert(agents.live.s6.followedUp.length === 2, 'both messages landed')
}

// ── 7. broadcast reaches every live agent ────────────────────────────────────
{
  const { agents } = stubAgents()
  const a = stubAgent()
  const b = stubAgent()
  agents.live = { a, b }
  const router = createRouter({ agents })
  const n = router.broadcast(message)
  assert(n === 2 && a.injected.length === 1 && b.injected.length === 1, 'broadcast reaches every live agent')
  // A scene that named no session is ambient: it must not start a turn in every live
  // agent, or one chatty extension multiplies into one model call per open session.
  assert(a.followedUp.length === 0 && b.followedUp.length === 0, 'and does not wake any of them')
}

// ── 8. no agents service at all: nothing throws ──────────────────────────────
{
  const router = createRouter({})
  assert((await router.deliver('s8', message)) === 'skipped', 'no registry means skipped, not a throw')
  assert(router.broadcast(message) === 0, 'no registry means nobody to broadcast to')
  router.dispose()
}

// ── 9. a storage fault is not "no such session" ─────────────────────────────
// THE CASE THAT MAKES SESSIONS DUPLICATE. dsh keys a session's identity by its id but
// its storage by its cwd, and its `stat` throws when one id turns up under two project
// directories. Answering "false" for that routes to `create`, which either duplicates
// the session or fails with a message about the wrong thing. A fault means "I could not
// tell", and the one move that is never right on a guess is creating.
{
  const { agents, calls } = stubAgents()
  const router = createRouter({
    agents,
    persistence: {
      async stat() {
        throw new Error('duplicate JSONL session id "s9" appears in multiple project directories')
      },
    },
    warn: (t) => { router.warned = t },
  })
  const how = await router.deliver('s9', message, { create: true })
  assert(how === 'skipped', 'a stat fault delivers nothing rather than creating')
  assert(calls.length === 0, 'no create was attempted on a storage fault')
  assert(String(router.warned).includes('cannot tell whether session s9 exists'), 'and the warning says which question went unanswered')
}

// ── 10. the create path is still reached when stat says "no" ────────────────
{
  const { agents, calls } = stubAgents()
  const router = createRouter({ agents, persistence: { async stat() { return undefined } } })
  assert((await router.deliver('s10', message, { create: true })) === 'created', 'undefined still means create')
  assert(calls.some((c) => c.startsWith('create:s10')), 'and create really ran')
}

// ── 11. what a scene session is created WITH ────────────────────────────────
// Two fields dsh will not tell you about until the turn fails, both learned from a real
// run: an agent with no `agentOptions.model` dies assembling its prompt on `{{model}}`,
// and one with no cwd dies on `{{cwd}}`. The turn ends in an error before the model is
// ever called, and the event sits in a session that cannot answer.
{
  const seen = []
  const agents = {
    get: () => undefined,
    list: () => [],
    create: async (options) => {
      seen.push(options)
      return { agent: { injected: [], followup(m) { this.injected.push(m) } } }
    },
    resume: async () => ({ agent: { followup() {} } }),
  }
  const router = createRouter({
    agents,
    persistence: { async stat() { return undefined } },
    defaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
  })
  await router.deliver('s11', message, { create: true })

  assert(seen[0].agentOptions?.model === 'm', 'the session is created with the default model')
  assert(typeof seen[0].meta?.cwd === 'string' && seen[0].meta.cwd.length > 0, 'and with a cwd, because the prompt needs one')

  const scene = []
  const router2 = createRouter({
    agents: { ...agents, create: async (o) => { scene.push(o); return { agent: { followup() {} } } } },
    persistence: { async stat() { return undefined } },
    defaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
  })
  await router2.deliver('s11b', message, { create: true, cwd: 'D:/scene' })
  assert(scene[0].meta.cwd === 'D:/scene', "a scene's cwd wins over the process default")
}

// ── 12. losing the create race resumes instead of dropping the event ─────────
// Two dsh processes running the same scene: both see `stat` say nothing, both create,
// one loses. Before this, the loser dropped the event and blamed "could not create".
{
  const calls = []
  const router = createRouter({
    agents: {
      get: () => undefined,
      list: () => [],
      create: async () => { calls.push('create'); throw new Error('session "s12" already exists') },
      resume: async () => { calls.push('resume'); return { agent: { followup() {} } } },
    },
    persistence: { async stat() { return undefined } },
  })
  assert((await router.deliver('s12', message, { create: true })) === 'resumed', 'a lost race resumes')
  assert(calls.join() === 'create,resume', 'create was tried first, then resume')

  const dead = createRouter({
    agents: {
      get: () => undefined,
      list: () => [],
      create: async () => { throw new Error('nope') },
      resume: async () => { throw new Error('also nope') },
    },
    persistence: { async stat() { return undefined } },
    warn: (t) => { dead.warned = t },
  })
  assert((await dead.deliver('s12b', message, { create: true })) === 'skipped', 'when both fail the event is skipped')
  assert(String(dead.warned).includes('could not create'), 'and the warning names the create failure')
}

if (failed) process.exitCode = 1
else console.log('ok — session routing verified')
