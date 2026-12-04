// The bridge's near end: a place for a mounted plugin's tools to land that is not dsh's
// tool list.
//
// WHY NOT JUST LET THEM REGISTER NORMALLY. dsh's tool list is what the model is told
// about, and it grows by one schema per tool, on every request, forever. A plugin mounted
// for its behaviour (a hook, a watcher, a workspace integration) usually brings tools the
// model should reach through `term` and not pay for up front. So the plugin is mounted
// with a `tools` that collects instead of publishes, and everything else on its ctx is
// the real thing — `effect`, `logger`, `agents`, the whole harness. The plugin is not
// adapted; one method is redirected.
//
// WHERE THE TOOLS SURFACE INSTEAD: bridge-server.mjs serves the collected map over MCP,
// termcp mounts that as an extension, and the model reaches them with
// `term call <handle> <tool> {…}`. One tool in dsh's list, any number behind termcp.
//
// THIS IS A WHITELIST, NOT A SUBCLASS. The collection happens on the way in, so a tool
// that should be model-facing can be registered against the real service by the plugin
// itself, or the operator can promote one later. Nothing here can silently publish.

/**
 * One collected tool, in the shape dsh plugins already write.
 * @typedef {object} BridgedTool
 * @property {string} name
 * @property {string} description
 * @property {object} parameters      JSON Schema for the arguments
 * @property {(args: any, exec: any) => Promise<any>} execute
 * @property {{ schema: object, render: (args: any, value: any) => any[] }} [output]
 * @property {(context: { agent?: any, signal?: AbortSignal }) => boolean | Promise<boolean>} [when]
 */

/**
 * A `tools` service that collects instead of publishing.
 *
 * ONLY `register` AND `get` ARE THIS BRIDGE'S BUSINESS. Everything else is inherited from
 * dsh's own service, unmodified — and that is a safety property, not laziness:
 * `definitions()`, `schemas()` and `view()` are how the model's tool list is built, so
 * merging the collection into them would put every collected tool straight back into the
 * list the bridge exists to keep short.
 *
 * `get(name)` reads both, because a plugin asking for a tool it registered should find it.
 * Lookup by name is not a listing, so this cannot widen what the model sees.
 *
 * @param {Map<string, BridgedTool>} into
 * @param {object} [opts]
 * @param {any} [opts.real]    dsh's own `tools` service; everything not overridden is this
 * @param {(t: string) => void} [opts.log]
 * @param {string} [opts.owner]  the ext this collection belongs to, for messages
 * @param {(off: () => void, name: string) => void} [opts.onRegister]  the mount's disposer hook
 */
export function collectingTools(into, { real, log = () => {}, owner = '', onRegister } = {}) {
  // Object.create, not a hand-written stub of every method: whatever dsh's service grows
  // next is inherited and correct by default, and only the two verbs below are the
  // bridge's business. A stub that listed methods would go stale — and the one that
  // mattered (`restrict`, `view`) would fail with `not a function`.
  const shim = real ? Object.create(real) : {}
  const at = (name) => (owner ? `${owner}: ` : '') + name

  shim.register = (definition, options = {}) => {
    const name = typeof definition?.name === 'string' ? definition.name.trim() : ''
    // Trimmed, because a name of spaces is a name the model can never spell.
    if (!name) throw new TypeError('a tool needs a name')
    if (typeof definition.execute !== 'function') throw new TypeError(`tool "${name}" needs an execute()`)

    // TWO EXTS CAN BOTH CALL THEIR TOOL `echo`, and neither is wrong. Without a
    // namespace the second one silently replaced the first — so ext-a's tool vanished
    // from the bridge while ext-a was still mounted and still believed it was reachable.
    //
    // The FIRST holder keeps the bare name, because the common case is one ext and the
    // model should see `echo`, not `ext-a__echo`. A collision gets the owner's name in
    // front, and says so in the log, which is the only place a person can see the choice.
    let published = name
    if (into.has(name)) {
      const prefix = owner ? `${owner.replace(/[^a-zA-Z0-9_-]/g, '-')}__` : ''
      published = `${prefix}${name}`
      let n = 2
      while (into.has(published)) published = `${prefix}${name}_${n++}`
      log(at(`"${name}" is taken; this one is published as "${published}"`))
    }

    // `when` IS KEPT, NOT DROPPED. dsh evaluates it per step to decide admission; a
    // bridged tool has exactly one step — the call — so it is evaluated there instead of
    // being ignored. Dropping it made `when: () => false` a tool that always ran.
    into.set(published, { ...definition, name: published, ...(options.when === undefined ? {} : { when: options.when }) })
    log(at(`collected tool "${published}"`))
    const off = () => {
      if (into.get(published)?.name === published) into.delete(published)
    }
    // AND THE MOUNT NEEDS IT TOO. dsh's registry ties every registration to the calling
    // context's fiber, so disposing the plugin takes its tools with it. A shim that only
    // returned the disposer would leave the tool reachable by `term call` after the plugin
    // was gone — a call into a plugin that no longer exists, which is what it did.
    onRegister?.(off, published)
    return off
  }

  shim.get = (name, scope, toolSet) => into.get(name) ?? real?.get?.(name, scope, toolSet)

  /**
   * A BATCH, IN dsh's OWN SHAPE: `{ calls: [tool-call…], signal, agent }` in, `{ results }`
   * out. A plugin reaching for `term` — or for a tool it registered itself — is the case
   * this exists for, and a `(name, args)` signature here answered that call with
   * `no collected tool named "[object Object]"`.
   *
   * ONLY NAMES THIS BRIDGE HOLDS ARE TAKEN OVER. Everything else goes to the real
   * registry, in one batch, because that is where those tools actually are.
   */
  shim.execute = async (input) => {
    const calls = Array.isArray(input?.calls) ? input.calls : []
    const mine = calls.filter((call) => into.has(String(call?.name)))
    if (mine.length === 0) {
      if (!real?.execute) throw new Error('no tool executor: the bridge holds no such tool and there is nothing to delegate to')
      return real.execute(input)
    }

    const results = []
    for (const call of calls) {
      const definition = into.get(String(call?.name))
      if (!definition) {
        const delegated = await real?.execute?.({ ...input, calls: [call] })
        results.push(
          ...(delegated?.results ?? [
            { callId: call?.id, result: { isError: true, value: `no tool named "${call?.name}"` } },
          ]),
        )
        continue
      }
      try {
        if (definition.when !== undefined && !(await definition.when({ agent: input?.agent, signal: input?.signal }))) {
          results.push({ callId: call?.id, result: { isError: true, value: `tool "${definition.name}" is not available right now` } })
          continue
        }
        // `arguments` is a JSON STRING, the same as a model would have produced.
        const args = typeof call?.arguments === 'string' ? JSON.parse(call.arguments || '{}') : (call?.arguments ?? {})
        const value = await definition.execute(args, { signal: input?.signal, callId: call?.id, agent: input?.agent })
        results.push({ callId: call?.id, result: { isError: false, value } })
      } catch (err) {
        // The plugin's own sentence, not a wrapper: the caller has to be able to correct.
        results.push({ callId: call?.id, result: { isError: true, value: String(err?.message ?? err) } })
      }
    }
    return { results }
  }

  return shim
}

/**
 * Mount a plugin with the collecting `tools` and the real everything-else.
 *
 * `ctx.extend` IS CORDIS'S OWN, not a shim of a shim: it hands back a context whose
 * properties shadow the parent's, and a plugin loaded through it registers its effects,
 * its listeners and its disposal against this plugin's fiber exactly as it would
 * anywhere else. Disposing the returned fiber unmounts it and its collection goes with
 * the map the caller owns.
 *
 * @param {any} ctx      the parent context (dsh-termcp's)
 * @param {any} plugin   the plugin module: `{ apply, inject?, name? }`
 * @param {unknown} config
 * @param {Map<string, BridgedTool>} into
 * @param {{ log?: (t: string) => void, owner?: string }} [opts]
 */
export function mountCollecting(ctx, plugin, config, into, opts = {}) {
  const offs = []
  const scoped = ctx.extend({
    tools: collectingTools(into, { ...opts, real: ctx.tools, onRegister: (off) => offs.push(off) }),
  })
  const fiber = scoped.plugin(plugin, config)
  // THE UNMOUNT HAS TO TAKE THE TOOLS WITH IT. `fiber.dispose()` tears down the plugin's
  // own effects, but the tools went into a map this plugin does not own — so the wrapper
  // disposes them here, once, and the collection matches what is actually mounted.
  return {
    ...fiber,
    dispose() {
      for (const off of offs.reverse()) off()
      offs.length = 0
      return fiber?.dispose?.()
    },
  }
}
