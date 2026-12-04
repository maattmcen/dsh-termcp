// A dsh plugin whose lifecycle drives the probe extension.
//
// This is the missing link in the exercise: not "a model happened to call a tool", but
// "dsh loaded a plugin, and that plugin's own lifecycle called an MCP server". What the
// call produces is a frame the peer speaks on its own, which termcp must carry back to a
// named session.
//
// IT CALLS THROUGH `term`, NOT THROUGH A PRIVATE CLIENT. The tool is the surface this
// host publishes to the model; a hook that reached around it would prove something about
// a path no user has. What the hook cannot do — and a model can — is choose a channel:
// `term` takes the termcp directive language, so the extension has to be addressable by
// a command the hook can write without knowing a handle.
import { createRouter } from '../sessions.mjs'

export const name = 'probe-hook'
export const inject = ['tools', 'agents']

const EXT = 'zz-probe'

export function apply(ctx, config = {}) {
  const log = (t) => ctx.logger?.info?.(`[probe-hook] ${t}`)
  const warn = (t) => ctx.logger?.warn?.(`[probe-hook] ${t}`)
  const router = createRouter({
    get agents() {
      return ctx.agents
    },
    log,
    warn,
  })
  ctx.effect(() => () => router.dispose(), 'probe-hook.router')

  /** One `term` call, through the registry, as a caller with no model. */
  async function term(cmd, extra) {
    // A BATCH OF ONE, in the shape dsh's own executor takes: `calls` of type tool-call
    // with `arguments` as the JSON string a model would have produced. Asking for a
    // single `{ name, arguments }` raises `Tool batch execution failed` and says nothing
    // about why — the shape is on `ToolBatchInput`, not in the error.
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: `probe-hook-${Date.now()}`, name: 'term', arguments: JSON.stringify({ cmd, ...(extra ?? {}) }) }],
      signal: AbortSignal.timeout(30_000),
    })
    const one = batch?.results?.[0]
    const value = one?.result?.value ?? one?.result?.content?.map?.((c) => c.text).join('') ?? ''
    if (one?.result?.isError) throw new Error(String(value))
    return String(value)
  }

  // THE LIFECYCLE MOMENT. `apply` running is the plugin being loaded, which is as early
  // as a hook can speak. It does not await: a plugin that blocks its own load on a
  // network round trip makes the whole profile wait for it.
  void (async () => {
    try {
      // The handle is minted per session and dies with it, so it is discovered rather
      // than configured. This is the friction worth reporting.
      const listing = await term(`ls ext --all`)
      const handle = listing.match(new RegExp(`${EXT}\\t\\w+\\t(\\S+)`))?.[1]
      if (!handle) {
        warn(`no live channel for ${EXT}:\n${listing}`)
        return
      }
      log(`calling ${EXT} on ${handle}`)
      const answer = await term(`call ${handle} ping`, { args: [{ note: 'from the plugin lifecycle' }] })
      log(`the extension answered: ${answer.trim().split('\n')[0]}`)

      // A SECOND CALL, TO FLUSH THE FIRST ONE'S EVENT — WITH A GAP IN BETWEEN.
      //
      // A peer answers and then speaks, so its own frame lands in the channel after the
      // reply, which is after the reader that was waiting for the reply has stopped.
      // termcp publishes `notifications/termcp/ext` where the frame leaves the stream, so
      // the next reader is what publishes it. Back-to-back calls race that: the second call
      // can read the pipe before the peer has written anything into it, and then the frame
      // waits for a third read that never comes. Waiting first makes the flush work.
      //
      // This is termcp's current shape rather than this probe's subject: what is under test
      // here is that a published frame reaches a session. It also means an extension that
      // speaks while nobody is calling `term` is heard late, or not at all — reported.
      await new Promise((r) => setTimeout(r, 400))
      await term(`call ${handle} ping`, { args: [{ note: 'flush' }] })
    } catch (err) {
      warn(`the lifecycle call failed: ${err?.message ?? err}`)
    }
  })()
}
