// Getting a message into a named session, whether or not it is running.
//
// dsh already owns both halves of this. `ctx.agents` publishes `create` / `resume` /
// `get`; `ctx.sessionPersistence` answers whether a session exists on disk at all.
// What it does NOT expose is the composition of them — `dsh-agent-loop` keeps
// `restoreOrCreateConfigured` private — so the three-step order lives here.
//
//   1. live            → inject, done
//   2. persisted       → resume, then inject
//   3. neither         → create, then inject        (unless the caller said not to)
//
// WHY THE SESSION ID IS THE WHOLE TRICK: `CreateAgentOptions.sessionId` is supplied by
// the caller, not minted. A scene that names `session: analysis` therefore recreates
// the same identity after a restart, and `resume` finds the same durable log. Nothing
// needs to be written down for the mapping to survive — the id IS the mapping.

/**
 * @typedef {object} RouterDeps
 * @property {{ get(id: string): any, create(o: any): Promise<any>, resume(o: any): Promise<any> }} [agents]
 * @property {{ stat(id: string): Promise<unknown> }} [persistence]
 * @property {(text: string) => void} [log]
 * @property {(text: string) => void} [warn]
 */

export function createRouter(deps = {}) {
  // KEEP `deps`, DO NOT DESTRUCTURE IT. Destructuring evaluates a getter once, at
  // construction time — which for a cordis service means reading it while the fiber
  // may not have it, and never seeing it again when it arrives. Reading through
  // `deps` makes "at use time" true rather than aspirational.
  const log = deps.log ?? (() => {})
  const warn = deps.warn ?? (() => {})
  const agentsOf = () => deps.agents

  /**
   * The model every agent this router creates runs on.
   *
   * NOT OPTIONAL IN PRACTICE, though the type says otherwise. `AgentOptions.provider` and
   * `.model` are both `?`, and an agent without them is created happily — then its first
   * prompt assembly fails, because the system prompt carries a `{{model}}` variable that
   * reads `agent.options.model`. The turn ends in an error before the model is ever
   * called, and the event sits in a session that cannot answer.
   */
  const agentOpts = () => {
    const selection = deps.defaultModel?.currentSelection?.()
    if (!selection?.provider || !selection?.model) return {}
    return { agentOptions: { provider: selection.provider, model: selection.model } }
  }
  const persistenceOf = () => deps.persistence

  /** Handles we made. Only these may be disposed — a handle is a teardown capability. */
  const owned = new Map()
  /** In-flight `ensure` calls, so two events for one absent session create it once. */
  const pending = new Map()

  /**
   * The live agent for `id`, or one brought back, or a new one.
   *
   * @param {string} id
   * @param {{ cwd?: string, create?: boolean }} [opts]
   * @returns {Promise<{ agent: any, how: 'live' | 'resumed' | 'created' } | undefined>}
   */
  async function ensure(id, opts = {}) {
    const sessionId = String(id ?? '').trim()
    if (!sessionId) return undefined

    const live = lookup(sessionId)
    if (live) return { agent: live, how: 'live' }

    if (pending.has(sessionId)) return pending.get(sessionId)

    const agents = agentsOf()
    if (!agents) return undefined

    const work = (async () => {
      // 2. A durable log means the session existed once: bring it back rather than
      //    starting a second one under the same id, which `create` would refuse
      //    anyway and which would read as a duplicate rather than a resume.
      let stored
      try {
        stored = await exists(sessionId)
      } catch (err) {
        // NOTHING IS CREATED ON A GUESS. A storage fault is the one case where creating
        // is the worst move available: it can leave the same id in two project
        // directories, which makes every later `list()` throw.
        warn(`cannot tell whether session ${sessionId} exists, so nothing was created: ${err?.message ?? err}`)
        return undefined
      }

      if (stored) {
        try {
          const handle = await agents.resume({ resumeSessionId: sessionId, ...agentOpts() })
          owned.set(sessionId, handle)
          log(`resumed session ${sessionId}`)
          return { agent: handle.agent, how: 'resumed' }
        } catch (err) {
          warn(`could not resume session ${sessionId}: ${err?.message ?? err}`)
          // Fall through only if the caller allows creation; otherwise there is
          // nothing left to try.
        }
      }

      // 3. Nothing on disk. Creating one is a policy choice, not a default: a scene
      //    that delivers only to existing sessions must not spawn one per typo.
      if (opts.create === false) return undefined

      try {
        // ALWAYS A CWD. dsh's own launcher passes `process.cwd()` for every session it
        // creates, and a session without one cannot assemble a prompt at all — the
        // system prompt carries a `{{cwd}}` variable and the turn dies before the model
        // is called. A scene's cwd is an override, not the only source.
        const handle = await agents.create({ sessionId, meta: { cwd: opts.cwd ?? process.cwd() }, ...agentOpts() })
        owned.set(sessionId, handle)
        log(`created session ${sessionId}`)
        return { agent: handle.agent, how: 'created' }
      } catch (err) {
        // LOST A RACE, NOT A FAILURE. Another dsh process running the same scene got
        // there first — `stat` said nothing because the session was not yet on disk.
        // Its log exists now, so the right move is the one that should have been taken.
        try {
          const handle = await agents.resume({ resumeSessionId: sessionId, ...agentOpts() })
          owned.set(sessionId, handle)
          log(`resumed session ${sessionId} (another process created it first)`)
          return { agent: handle.agent, how: 'resumed' }
        } catch {
          warn(`could not create session ${sessionId}: ${err?.message ?? err}`)
          return undefined
        }
      }
    })().finally(() => pending.delete(sessionId))

    pending.set(sessionId, work)
    return work
  }

  function lookup(id) {
    const agents = agentsOf()
    if (!agents?.get) return undefined
    try {
      return agents.get(id)
    } catch {
      // A disposed registry throws rather than answering "no": during teardown the
      // honest reading is that nothing is live.
      return undefined
    }
  }

  async function exists(id) {
    const persistence = persistenceOf()
    if (!persistence?.stat) return false
    // A FAULT IS NOT AN ANSWER. `stat` returning undefined means "no such session"; it
    // THROWING means "I could not tell" — a broken backend, an unreadable root, or dsh's
    // own duplicate-id error. Swallowing that as `false` routes to `create`, which either
    // duplicates a session or fails with a message about the wrong thing. Let it out and
    // let the caller decide.
    return Boolean(await persistence.stat(id))
  }

  return {
    /**
     * Deliver one message to one session.
     *
     * @param {string} id
     * @param {object} message a complete UserMessage
     * @param {{ cwd?: string, create?: boolean }} [opts]
     * @returns {Promise<'live' | 'resumed' | 'created' | 'skipped'>}
     */
    async deliver(id, message, opts = {}) {
      const found = await ensure(id, opts)
      if (!found) return 'skipped'
      found.agent.followup?.(message)
      return found.how
    },

    /**
     * Deliver to every live agent, for an event that names no session.
     *
     * @param {object} message
     * @returns {number} how many agents got it
     */
    broadcast(message) {
      let count = 0
      for (const agent of liveAgents()) {
        try {
          agent.inject?.(message)
          count++
        } catch (err) {
          warn(`could not deliver to an agent: ${err?.message ?? err}`)
        }
      }
      return count
    },

    /** Session ids this router brought up, for diagnostics and tests. */
    ownedIds() {
      return [...owned.keys()]
    },

    /** Tear down what this router brought up. The durable log survives. */
    dispose() {
      for (const [id, handle] of owned) {
        Promise.resolve(handle?.dispose?.()).catch((err) => warn(`disposing ${id}: ${err?.message ?? err}`))
      }
      owned.clear()
    },
  }

  function liveAgents() {
    try {
      return agentsOf()?.list?.() ?? []
    } catch {
      return []
    }
  }
}
