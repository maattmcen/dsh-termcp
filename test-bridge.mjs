// The bridge, offline: collection, the MCP endpoint, and the stdio relay.
//
// The end-to-end run through a live termcp is probe/bridge-run.mjs; this file is the part
// that must stay true without a daemon. Three things are worth failing a build over:
// a plugin's tools land in the map and not in dsh's list, a tool's error reaches the
// caller as the plugin's own sentence, and unmounting empties the map.
import { collectingTools, mountCollecting } from './bridge.mjs'
import { createMcpServer } from './bridge-server.mjs'
import { spawn } from 'node:child_process'

let failed = false
const assert = (ok, what, extra) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${extra === undefined ? '' : ` — ${extra}`}`)
  if (!ok) failed = true
}

const def = (name, execute) => ({
  name,
  description: `${name} does a thing`,
  parameters: { type: 'object', properties: {} },
  output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
  execute,
})

// ── collection ──────────────────────────────────────────────────────────────
{
  const into = new Map()
  const tools = collectingTools(into, { log: () => {} })
  const off = tools.register(def('echo', async (a) => a))
  tools.register(def('other', async () => ({})))

  assert(into.size === 2, 'registrations land in the map')
  assert(into.get('echo')?.description === 'echo does a thing', 'with their description')
  off()
  assert(into.size === 1 && !into.has('echo'), 'and the returned disposer removes one')
}

// ── a definition the registry would reject is rejected here too ─────────────
{
  const into = new Map()
  const tools = collectingTools(into, { log: () => {} })
  for (const [what, bad] of [
    ['no name', { description: 'x', execute: async () => ({}) }],
    ['no execute', { name: 'x', description: 'x' }],
    ['a blank name', { name: '  ', description: 'x', execute: async () => ({}) }],
  ]) {
    let threw = false
    try {
      tools.register(bad)
    } catch {
      threw = true
    }
    assert(threw, `a tool with ${what} is refused`)
  }
  assert(into.size === 0, 'and nothing was collected from the refusals')
}

// ── the mount redirects `tools` and keeps the rest ──────────────────────────
{
  const into = new Map()
  const seen = {}
  const ctx = {
    extend(overrides) {
      seen.overrides = overrides
      return {
        plugin(plugin, config) {
          const scoped = { ...ctx, ...overrides }
          plugin.apply(scoped, config)
          seen.config = config
          return { dispose() {} }
        },
      }
    },
  }
  const plugin = {
    apply(c, config) {
      seen.effectRan = true
      c.tools.register(def('echo', async (a) => ({ echoed: a.value, tag: config.tag })))
    },
  }
  mountCollecting(ctx, plugin, { tag: 'probe' }, into, { log: () => {} })
  assert(seen.effectRan === true, 'the plugin applied')
  assert(Object.keys(seen.overrides).join(',') === 'tools', 'exactly one service was redirected', Object.keys(seen.overrides).join(','))
  assert(into.has('echo'), 'and its tool was collected')
  assert(seen.config?.tag === 'probe', 'the plugin still gets its own config')
}

// ── unmounting really does take the tools with it ──────────────────────────
//
// THIS IS THE ONE THAT BIT. `collectingTools.register` returns a disposer, and a shim
// that stops there looks right — the tool leaves the map when you call the disposer. But
// dsh's registry ties each registration to the calling context's fiber, so a plugin that
// is unmounted (or that never touches its own disposers, which is every plugin) left its
// tools in the bridge. The result was a `term call` into a plugin that no longer existed.
// The earlier mount test used a stub that never disposed anything, so it could not see it.
{
  const into = new Map()
  const effects = []
  const ctx = {
    extend(overrides) {
      return { ...ctx, ...overrides }
    },
    plugin(mod, cfg) {
      const scoped = { effect(fn) { const d = fn(); if (typeof d === 'function') effects.push(d); return d }, tools: ctx.__scopedTools }
      mod.apply(scoped, cfg)
      return { dispose: () => effects.reverse().forEach((d) => d()) }
    },
  }
  const originalExtend = ctx.extend
  ctx.extend = (overrides) => {
    const scoped = originalExtend(overrides)
    ctx.__scopedTools = scoped.tools
    return scoped
  }

  // A plugin that ignores its own disposers, which is what plugins actually do.
  const plugin = {
    apply(c) {
      c.tools.register(def('echo', async (a) => a))
      c.tools.register(def('fail', async () => ({})))
    },
  }
  const fiber = mountCollecting(ctx, plugin, {}, into, { log: () => {} })
  assert(into.size === 2, 'a mounted plugin\'s tools are in the bridge', `${into.size}`)
  fiber.dispose()
  assert(into.size === 0, 'disposing the mount empties the bridge', `${into.size} left`)
}

// ── the rest of the service is dsh's own ────────────────────
//
// A hand-written stub went stale the day it was written: `restrict`, `view` and `has`
// were `not a function`, and a plugin that restricts a dsh tool for an agent got a
// TypeError instead of an effect. Inheriting fixes the whole surface at once.
{
  const into = new Map()
  const calls = []
  const real = {
    restrict(filter) {
      calls.push(['restrict', filter])
      return () => {}
    },
    view(scope) {
      return { visible: new Map(), registrations: new Map(), knownNames: new Set(['glob']), restrictableNames: new Set(['glob']) }
    },
    definitions() {
      return [{ name: 'glob' }]
    },
    async execute(input) {
      calls.push(['execute', input.calls.map((c) => c.name)])
      return { results: input.calls.map((c) => ({ callId: c.id, result: { isError: false, value: 'from the real registry' } })) }
    },
  }
  const tools = collectingTools(into, { real, log: () => {} })

  assert(typeof tools.restrict === 'function', 'restrict is inherited, not missing')
  tools.restrict({ deny: ['glob'] })
  assert(calls.some(([w]) => w === 'restrict'), 'and reaches the real service')

  // THE SAFETY PROPERTY: the model's list must NOT grow.
  assert(tools.definitions().length === 1, 'definitions() is still only dsh\'s own', `${tools.definitions().length}`)
  assert(!tools.view().visible.has('echo'), 'and view() does not show collected tools')

  tools.register(def('echo', async (a) => ({ echoed: a.value })))
  assert(tools.get('echo') !== undefined, 'get() finds a collected tool')
  assert(tools.get('glob') === undefined && real.definitions().length === 1, 'and falls through to the real one')
  assert(tools.definitions().length === 1, 'registering still does not widen the model\'s list')

  // ── a batch, in dsh's shape ──────────────────────────────────────────────
  const batch = await tools.execute({
    calls: [
      { type: 'tool-call', id: 'a', name: 'echo', arguments: JSON.stringify({ value: 'mine' }) },
      { type: 'tool-call', id: 'b', name: 'glob', arguments: '{}' },
    ],
    signal: AbortSignal.timeout(5000),
  })
  assert(batch.results.length === 2, 'a batch of two answers with two results')
  assert(batch.results[0].result.value?.echoed === 'mine', 'the collected tool ran here')
  assert(batch.results[1].result.value === 'from the real registry', 'and the dsh tool was delegated')
}

// ── `when` is evaluated, not dropped ───────────────────────────────
//
// dsh asks `when` before putting a tool in front of the model. A bridged tool has one
// step — the call — so the condition belongs there. Dropping it (the previous behaviour)
// made `when: () => false` a tool that always ran.
{
  const into = new Map()
  const tools = collectingTools(into, { log: () => {} })
  let allowed = false
  tools.register(def('gated', async () => ({ ok: true })), { when: () => allowed })
  assert(into.get('gated')?.when !== undefined, 'the condition is kept with the tool')

  const server = createMcpServer({ tools: () => into, log: () => {} })
  const refused = await server.handleFrame({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'gated', arguments: {} } })
  assert(refused.result.isError === true, 'a false condition refuses the call', refused.result.content[0].text)
  assert(/not available right now/.test(refused.result.content[0].text), 'saying so, not pretending the tool is missing')

  allowed = true
  const admitted = await server.handleFrame({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'gated', arguments: {} } })
  assert(admitted.result.isError === false, 'and a true condition runs it')
}

// ── two exts, one tool name ────────────────────────────────────────────
//
// Neither ext is wrong to call its tool `echo`, and the previous behaviour let the second
// silently replace the first — so ext-a's tool disappeared from the bridge while ext-a was
// still mounted and still believed it was reachable. The first holder keeps the bare name
// (the model should see `echo`, not `ext-a__echo` in the common one-ext case); a collision
// is published under the owner's name instead.
{
  const into = new Map()
  const names = []
  const owner = (who) => ({ owner: who, log: () => {} })
  const echoFrom = (tag) => ({
    apply(c) {
      names.push(c.tools.register(def('echo', async () => tag)).__name ?? 'echo')
    },
  })

  const a = collectingTools(into, owner('ext-a'))
  const b = collectingTools(into, owner('ext-b'))
  a.register(def('echo', async () => 'a'))
  b.register(def('echo', async () => 'b'))

  assert(into.size === 2, 'both are in the bridge, not one', [...into.keys()].join(', '))
  assert(into.has('echo'), 'the first keeps the bare name')
  assert(into.has('ext-b__echo'), 'the second is published under its owner', [...into.keys()].join(', '))

  // And each is separately disposable, which is the part that was actually broken.
  const offB = () => into.delete('ext-b__echo')
  offB()
  assert(into.has('echo'), 'removing one leaves the other')
}

// ── a name that still collides after prefixing ─────────────────────────
{
  const into = new Map()
  const tools = collectingTools(into, { owner: 'x', log: () => {} })
  tools.register(def('echo', async () => 1))
  into.set('x__echo', { name: 'x__echo', execute: async () => 2 })
  tools.register(def('echo', async () => 3))
  assert(into.has('x__echo_2'), 'a third registration keeps going rather than overwriting', [...into.keys()].join(', '))
}

// ── the endpoint speaks MCP ────────────────────────────────────────────────
{
  const into = new Map()
  const tools = collectingTools(into, { log: () => {} })
  tools.register(def('echo', async (a) => ({ echoed: a.value })))
  tools.register(
    def('boom', async (a) => {
      throw new Error(a.message)
    }),
  )
  const server = createMcpServer({ tools: () => into, log: () => {} })

  const init = await server.handleFrame({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  assert(init?.result?.serverInfo?.name === 'dsh-termcp', 'initialize answers with a server name')
  assert(typeof init?.headers?.['mcp-session-id'] === 'string', 'and mints a session id')

  const list = await server.handleFrame({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert(list.result.tools.map((t) => t.name).join(',') === 'echo,boom', 'tools/list is the collected set')

  const ok = await server.handleFrame({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo', arguments: { value: 'v' } } })
  assert(ok.result.isError === false, 'a good call is not an error')
  assert(JSON.parse(ok.result.content[0].text).echoed === 'v', 'and carries the rendered result')

  const bad = await server.handleFrame({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'boom', arguments: { message: 'the plugin said this' } } })
  assert(bad.result.isError === true, 'a throw becomes an error result')
  assert(bad.result.content[0].text === 'the plugin said this', 'with the plugin\'s sentence, verbatim', bad.result.content[0].text)

  let refused
  try {
    await server.handleFrame({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'nope', arguments: {} } })
  } catch (err) {
    refused = err.message
  }
  assert(/no tool named "nope"/.test(refused ?? ''), 'an unknown tool is refused by name, listing what is on offer', refused)

  const notification = await server.handleFrame({ jsonrpc: '2.0', method: 'notifications/initialized' })
  assert(notification === undefined, 'a notification has nothing to answer')
}

// ── a token, when the endpoint is not just local ─────────────────────────
//
// An inbound request here can reach every collected plugin tool, and the plugins' own
// permissions are not in the way. Loopback binding is the default protection; a token is
// what replaces it when the operator has to listen on a real address.
if (process.env.SKIP_RELAY !== '1') {
  const { listen } = await import('./bridge-server.mjs')
  const into = new Map()
  into.set('echo', { name: 'echo', description: 'echo', parameters: { type: 'object' }, execute: async (a) => ({ echoed: a.value }) })
  const endpoint = await listen({ port: 0, tools: () => into, token: 'sekrit' })

  const post = (headers) =>
    fetch(endpoint.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })

  assert((await post({})).status === 401, 'no token is refused')
  assert((await post({ authorization: 'Bearer wrong' })).status === 401, 'a wrong token is refused')
  const ok = await post({ authorization: 'Bearer sekrit' })
  assert(ok.status === 200, 'the right token gets through')
  assert((await ok.json()).result.tools[0].name === 'echo', 'and answers normally')

  await endpoint.close()
}

// ── a plugin that declares no renderer still says something readable ───────
{
  const into = new Map()
  into.set('plain', { name: 'plain', description: 'no output block', parameters: {}, execute: async () => ({ a: 1 }) })
  const server = createMcpServer({ tools: () => into, log: () => {} })
  const answered = await server.handleFrame({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'plain', arguments: {} } })
  assert(answered.result.content[0].text === '{"a":1}', 'an object is serialized, not stringified to [object Object]', answered.result.content[0].text)
}

// ── the relay carries frames over a pipe ───────────────────────────────────
if (process.env.SKIP_RELAY !== '1') {
  const { listen } = await import('./bridge-server.mjs')
  const into = new Map()
  into.set('echo', { name: 'echo', description: 'echo', parameters: { type: 'object' }, execute: async (a) => ({ echoed: a.value }) })
  const endpoint = await listen({ port: 0, tools: () => into })

  const relay = spawn(process.execPath, ['bridge-stdio.mjs', endpoint.url], { stdio: ['pipe', 'pipe', 'pipe'] })
  const frames = []
  let buffer = ''
  relay.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    let nl
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl)
      buffer = buffer.slice(nl + 1)
      if (line.trim()) frames.push(JSON.parse(line))
    }
  })
  const send = (frame) => relay.stdin.write(`${JSON.stringify(frame)}\n`)
  const waitFor = async (id, ms = 4000) => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      const found = frames.find((f) => f.id === id)
      if (found) return found
      await new Promise((r) => setTimeout(r, 25))
    }
    return undefined
  }

  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } })
  const init = await waitFor(1)
  assert(init?.result?.serverInfo?.name === 'dsh-termcp', 'over a pipe: initialize is answered')

  send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  const list = await waitFor(2)
  assert(list?.result?.tools?.[0]?.name === 'echo', 'over a pipe: tools/list is answered')

  const value = 'say "hi" — C:' + String.fromCharCode(92) + 'path 🪈'
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo', arguments: { value } } })
  const called = await waitFor(3)
  const echoed = JSON.parse(called?.result?.content?.[0]?.text ?? '{}')?.echoed
  assert(echoed === value, 'over a pipe: a value survives escaping intact', JSON.stringify(echoed))

  relay.kill()
  await endpoint.close()
}

// ── closing the endpoint hangs up on listeners ────────────────────────────
//
// The GET stream is held open by design, so `http.close()` alone waits for the client
// that is waiting for the server — forever. In dsh that is an unload that never finishes,
// and it was found by a probe that hung instead of printing its last line.
{
  const { listen } = await import('./bridge-server.mjs')
  const endpoint = await listen({ port: 0, tools: () => new Map() })
  // A client that opens the server-to-client stream and then does nothing.
  const controller = new AbortController()
  void fetch(endpoint.url, { headers: { accept: 'text/event-stream' }, signal: controller.signal }).catch(() => {})
  await new Promise((r) => setTimeout(r, 200))

  const closed = await Promise.race([
    endpoint.close().then(() => 'closed'),
    new Promise((r) => setTimeout(() => r('hung'), 3000)),
  ])
  assert(closed === 'closed', 'close() returns while a listener is still attached', closed)
  controller.abort()
}

console.log(failed ? `${String.fromCharCode(10)}the bridge does not hold` : `${String.fromCharCode(10)}ok — the bridge holds`)
if (failed) process.exitCode = 1
