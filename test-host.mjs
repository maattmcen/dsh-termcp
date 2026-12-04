import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// One runnable check for index.mjs: the Host mounts what a termcp extension asks
// for, and unmounts it when the extension stops asking.
//
// It drives a REAL termcp (the same `daemon stdio` the plugin spawns) and a stub
// cordis context, so the loop under test is the real one: MCP call → parse JSON →
// import → ctx.plugin, and the same in reverse.
const HOST = '127.0.0.1'
const PORT = process.env.TERMCP_PORT ?? '18765'
const BASE = `http://${HOST}:${PORT}`
const EXT = 'zz-termcp-host-test'

const post = async (path, body, contentType = 'application/json') => {
  const r = await fetch(`${BASE}${path}`, { method: 'POST', headers: { 'Content-Type': contentType }, body })
  return r.status
}
const putExt = async (body, contentType = 'application/json') => {
  const r = await fetch(`${BASE}/api/extensions/${EXT}`, {
    method: 'PUT',
    headers: { 'Content-Type': contentType },
    body,
  })
  return r.status
}
const delExt = async () => {
  await fetch(`${BASE}/api/extensions/${EXT}`, { method: 'DELETE' })
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let failed = false
const assert = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failed = true
}

/**
 * A cordis context with only the things index.mjs touches.
 *
 * `inject` mirrors the real one closely enough to catch the failure that a plain object
 * cannot: cordis THROWS on a service read that was not declared, and it runs an
 * `inject` callback only when every listed service is present. Both are reproduced
 * here, because a stub that answers every property would let the plugin look correct
 * while a real boot refuses it.
 */
function stubCtx({ persistence, web = false } = {}) {
  const disposers = []
  const registered = []
  const children = []
  const injectCalls = []
  const own = []
  let injectActivated = 0
  const ctx = {
    registered,
    children,
    injectCalls,
    get injectActivated() {
      return injectActivated
    },
    fiber: { getEffects: () => own },
    logger: { info: () => {}, warn: (m) => console.error('   warn:', m) },
    effect(fn, label) {
      // cordis keeps a label per effect and reports the tree; the drawer reads that tree,
      // so the stub has to keep one too or the read has nothing to find.
      own.push({ label: label ?? '', children: [] })
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
      return d
    },
    agents: { list: () => [] },
    sessionPersistence: persistence,
    // Only when the test wants the status route: `webServer` is optional in the real
    // context, and handing it over unconditionally would stop testing that.
    webServer: web ? {
      routes: [],
      register(route) {
        const at = ctx.webServer.routes.findIndex((r) => r.kind === route.kind && r.path === route.path)
        if (at >= 0) throw new Error(`duplicate route ${route.path}`)
        ctx.webServer.routes.push(route)
        return () => {
          const i = ctx.webServer.routes.indexOf(route)
          if (i >= 0) ctx.webServer.routes.splice(i, 1)
        }
      },
    } : undefined,
    // CORDIS'S OWN `extend`, for the one caller that has it: the bridge mounts a plugin
    // with `tools` redirected and everything else real. A stub without it would fail
    // every mount for a reason that has nothing to do with what is being tested.
    extend(overrides) {
      return { ...ctx, ...overrides }
    },
    inject(services, callback) {
      injectCalls.push([...services])
      // Like cordis: the callback runs only when every listed service is present.
      if (!services.every((name) => ctx[name] !== undefined)) return { dispose: () => {} }
      injectActivated++
      const inner = []
      callback({
        ...ctx,
        effect(fn) {
          const d = fn()
          if (typeof d === 'function') inner.push(d)
          return d
        },
      })
      return { dispose: () => inner.reverse().forEach((d) => d()) }
    },
    get: (name) => (name === 'agents' ? ctx.agents : undefined),
    tools: {
      register(def) {
        registered.push(def)
        return () => {
          const at = registered.indexOf(def)
          if (at >= 0) registered.splice(at, 1)
        }
      },
    },
    plugin(mod, cfg) {
      // `this` IS THE CALLING CONTEXT, and it is not always `ctx`: the bridge mounts a
      // plugin on a context with `tools` redirected, and a stub that ignored that would
      // hand every bridged plugin the wrong `tools` — or none.
      const parent = this ?? ctx
      const childDisposers = []
      const effects = []
      mod.apply?.(
        {
          ...parent,
          effect(fn, label) {
            effects.push({ label: label ?? '', children: [] })
            const d = fn()
            if (typeof d === 'function') childDisposers.push(d)
            return d
          },
        },
        cfg,
      )
      const fiber = { dispose: () => childDisposers.reverse().forEach((d) => d()), getEffects: () => effects }
      children.push(fiber)
      return fiber
    },
    async unload() {
      for (const d of disposers.reverse()) await d?.()
    },
  }
  return ctx
}

const TEMPLATE = [
  'target = "internal"',
  'enabled = true',
  'mode = "pipe"',
  'command = "{{command}}"',
  '',
  '[dsh]',
  'body = "{{dsh}}"',
  '',
  '[params.command]',
  'type = "string"',
  'help = "the scene server"',
  '',
  '[params.dsh]',
  'type = "table"',
  'help = "the scene this extension declares"',
  '',
].join('\n')

/** Call the status route the way the drawer does, and parse what it says. */
async function statusOf(ctx) {
  const route = ctx.webServer.routes.find((r) => r.path === '/dsh-termcp/status')
  let body
  const res = { writeHead: () => {}, end: (v) => { body = JSON.parse(v) } }
  route.handler({ method: 'GET' }, res)
  return body
}

// The externalised shape: a scene names its plugins, its session, and where that
// session is created.
const sceneConfig = (plugins, extra = {}) => ({ scenes: [{ name: 'test', plugins, ...extra }] })

const { apply, termcpArgv, bridgeTemplate } = await import('./index.mjs')

// ── the document the bridge stores ──────────────────────────────────────
//
// An extension is written whole now: the field flags are gone, so this string IS the
// registration. It has to parse as TOML, name itself, and carry the one field whose absence
// is silent (`mode = "pipe"` — without it the extension sits at `probing` for ever).
{
  const { parse } = await import('smol-toml')

  const pipe = parse(bridgeTemplate({ name: 'dsh-bridge', transport: 'stdio', url: 'http://127.0.0.1:3000/mcp' }))
  assert(pipe.name === 'dsh-bridge', 'the document names itself, which termcp checks against the positional name')
  assert(pipe.mode === 'pipe', 'a spawned extension declares mode, which is silent when missing')
  assert(pipe.enabled === true && pipe.resident === true, 'and is enabled and resident')
  assert(pipe.args?.[0]?.endsWith('bridge-stdio.mjs'), 'its argv is the relay', JSON.stringify(pipe.args))
  assert(pipe.args?.[1] === 'http://127.0.0.1:3000/mcp', 'then the endpoint')
  assert(pipe.target === 'internal', 'it stays on this machine, which is where its paths exist')

  const withToken = parse(bridgeTemplate({ name: 'x', transport: 'stdio', url: 'http://h:1/mcp', token: 't0k' }))
  assert(withToken.args?.[2] === 't0k', 'a token rides as the relay\'s third argument')

  const http = parse(bridgeTemplate({ name: 'x', transport: 'http', url: 'http://h:1/mcp', token: 't0k' }))
  assert(http.url === 'http://h:1/mcp', 'an http extension declares the url')
  assert(http.headers?.authorization === 'Bearer t0k', 'and its token as a header table')
  assert(http.mode === undefined, 'and NO mode: a mode would give it a byte pipe with no process behind it')
  assert(http.command === undefined, 'and nothing to run')
}

// ── how the connection is spelled ────────────────────────────────────────
//
// Two shapes that are NOT interchangeable, and getting it wrong is silent: `daemon stdio`
// treats --host as a BIND address, so a remote host there starts a local instance that
// pretends to be the remote one. The URL form is the only client shape, and it takes no
// --host/--port at all.
{
  const local = termcpArgv({ host: '127.0.0.1', port: 18765 })
  assert(local.slice(1, 3).join(' ') === 'daemon stdio', 'by default the bridge ensures a local instance')
  assert(local.includes('--host') && local.includes('127.0.0.1'), 'binding loopback')
  assert(local.includes('18765'), 'on the configured port')

  const remote = termcpArgv({ endpoint: 'http://rock64:18765/stream', host: '127.0.0.1', port: 18765 })
  assert(remote.slice(1, 3).join(' ') === 'stdio http://rock64:18765/stream', 'an endpoint switches to the client form', remote.slice(1).join(' '))
  assert(!remote.includes('--host'), 'and drops --host, which would have been a bind address')
  assert(!remote.includes('daemon'), 'and never launches anything')

  const withArgs = termcpArgv({ endpoint: 'http://r:1/stream', host: 'h', port: 1, args: ['--auth-token', 't'] })
  assert(withArgs.join(' ').endsWith('--auth-token t'), 'extra flags follow the endpoint, where they are parsed')
}

// ── two combinations that must be refused, not attempted ─────────────────
//
// Both of these look like they should work and neither can. Refusing beats a mount that
// reports success while serving nothing, which is what each of them produced.
{
  // Each accepted config opens a real connection to an endpoint that is nonsense on
  // purpose, so the ctx is unloaded afterwards — a test that leaves a child process and a
  // reconnect timer behind does not exit, and `npm test` then hangs instead of failing.
  const attempt = async (config) => {
    const ctx = stubCtx()
    try {
      const ready = apply(ctx, { ...config, mount: false })
      ready?.catch?.(() => {})
      await new Promise((r) => setTimeout(r, 50))
      return undefined
    } catch (err) {
      return err.message
    } finally {
      await ctx.unload()
    }
  }

  const both = await attempt({ endpoint: 'http://rock64:18765/stream', bridge: { mode: 'stdio' } })
  assert(both !== undefined, 'a bridge against another machine is refused')
  assert(/Run dsh-termcp on the machine termcp runs on/.test(both ?? ''), 'pointing at the fix, not a workaround', both?.slice(0, 70))

  const open = await attempt({ bridge: { host: '0.0.0.0' } })
  assert(open !== undefined, 'a non-loopback bridge without a token is refused')
  assert(/no bridge.token is set/.test(open ?? ''), 'saying what to set instead', open?.slice(0, 60))

  // And the ones that must NOT be refused — including a bridge against a termcp on this
  // same machine reached by URL, which is a legitimate deployment (a custom port, a
  // separately started daemon).
  assert((await attempt({ endpoint: 'http://127.0.0.1:18765/stream', bridge: { mode: 'stdio' } })) === undefined, 'a loopback endpoint plus a bridge is fine: same filesystem')
  assert((await attempt({ endpoint: 'http://rock64:18765/stream', bridge: { mode: 'off' } })) === undefined, 'a remote endpoint with the bridge off is fine')
  assert((await attempt({ bridge: { host: '0.0.0.0', token: 't' } })) === undefined, 'a non-loopback bridge with a token is fine')
}

// The config surface first: it needs no daemon and fails fast.
for (const bad of [0, 70000, '18765', 1.5]) {
  let threw = false
  try {
    apply(stubCtx(), { port: bad })
  } catch {
    threw = true
  }
  assert(threw, `port ${JSON.stringify(bad)} is refused`)
}

try {
  await delExt()
  const created = await post(`/api/extensions?name=${EXT}`, TEMPLATE, 'application/toml')
  assert(created === 201, `extension template stored (${created})`)

  globalThis.__dshTermcpFixture = { applied: [], disposed: [] }

  const ctx = stubCtx()
  await apply(ctx, {
    host: HOST,
    port: Number(PORT),
    ...sceneConfig([{ name: './test-fixture.mjs', config: { id: 'a' } }]),
  })

  assert(ctx.registered.some((t) => t.name === 'term'), 'the `term` tool is registered')
  const term = ctx.registered.find((t) => t.name === 'term')
  const guide = await term.execute({ cmd: '' }, {})
  assert(typeof guide === 'string' && guide.length > 20, 'the tool answers with termcp text')

  // The mount loop's first pass runs immediately; give it room for two MCP calls.
  await sleep(2000)
  assert(globalThis.__dshTermcpFixture.applied.includes('a'), 'the child plugin was applied')

  // Unloading is what unmounts: with scenes from this plugin's own config nothing
  // can move them while it is loaded, and an edit reloads the plugin.
  await ctx.unload()
  assert(globalThis.__dshTermcpFixture.disposed.includes('a'), 'unloading disposes the child plugin')
  assert(!ctx.registered.some((t) => t.name === 'term'), 'unloading the host unregisters the tool')

  // ── the cordis contract ────────────────────────────────────────────────────
  // A real context THROWS on a service the plugin never declared, so the declaration is
  // part of the plugin's correctness, not a formality. `sessionPersistence` is the other
  // half: requested, never required.
  {
    const { inject } = await import('./index.mjs')
    assert(inject?.includes?.('tools') && inject?.includes?.('agents'), 'tools and agents are declared, or a real ctx refuses to load the plugin')
    assert(ctx.injectCalls.some((s) => s.includes('sessionPersistence')), 'persistence is requested as an optional service')
    assert(ctx.injectActivated === 0, 'with no persistence the binding is never made, and nothing throws')

    const withPersistence = stubCtx({ persistence: { stat: async () => undefined } })
    await apply(withPersistence, { host: HOST, port: Number(PORT), scenes: [] })
    assert(withPersistence.injectActivated === 1, 'with persistence present the binding is made, once')
    await withPersistence.unload()
  }

  // ── the wiring the drawer draws ─────────────────────────────────────────────
  // The route is the drawer's only data source, so what it reports is a contract: one
  // row per ext, the plugins that ext asked for, and — per mounted plugin — the labels
  // cordis itself recorded. Reading the ledger instead of tallying separately is what
  // makes the drawer unable to disagree with what is loaded.
  {
    const web = stubCtx({ web: true })
    await apply(web, {
      host: HOST,
      port: Number(PORT),
      ...sceneConfig([{ name: './test-fixture.mjs', config: { id: 'a' } }]),
    })
    await sleep(2000)

    const route = web.webServer.routes.find((r) => r.path === '/dsh-termcp/status')
    assert(route !== undefined, 'the status route is registered')

    let body
    const res = { writeHead: () => {}, end: (v) => { body = JSON.parse(v) } }
    route.handler({ method: 'GET' }, res)

    assert(body.connection.port === Number(PORT), 'the route reports the daemon it connected to')
    assert(body.scenes.length === 1, 'one row per ext')
    assert(body.scenes[0].ext === 'test', 'the row is named by the ext')
    assert(body.scenes[0].session === null, 'an ext that named no session reports null, not a guess')
    assert(body.scenes[0].plugins.join() === './test-fixture.mjs', 'the row lists the plugins that ext asked for')
    assert(
      body.mounted.some((m) => m.name === './test-fixture.mjs' && m.effects.includes('fixture:a')),
      'a mounted plugin carries the labels cordis recorded for it',
    )
    assert(body.effects.includes('dsh-termcp.tool'), 'the plugin reports its own hooks too')
    // THE BRIDGE IS PART OF THE CONTRACT: a mount list without it cannot tell you whether
    // the mounted tools are reachable, which is the question the drawer is open for.
    assert(body.bridge !== undefined, 'the route reports the bridge')
    assert(body.bridge.state === 'mounted', 'which reached termcp in this run', body.bridge.state)
    assert(typeof body.bridge.tools === 'number', 'with a tool count', String(body.bridge.tools))
    await web.unload()
  }

  // ── an extension folder is a mount, and its session is its name ────────────
  //
  // This is the whole zero-configuration path: copy a folder into the extension
  // directory, and the plugin inside it is mounted with no config written anywhere.
  const root = await mkdtemp(join(tmpdir(), 'dsh-termcp-'))
  const extDirs = join(root, 'extensions')
  const alsoLocal = join(root, 'vendored')
  const dshHalf = (dir) => join(dir, 'dsh')
  for (const [base, name] of [[extDirs, 'analysis'], [alsoLocal, 'far']]) {
    await mkdir(dshHalf(join(base, name)), { recursive: true })
    // The fixture as a list of lines: no escapes to get wrong, and the plugin it
    // writes is the smallest possible dsh half.
    const lines = [
      'export const name = "fixture"',
      'export function apply(ctx) {',
      '  globalThis.__dshTermcpFixture.applied.push(' + JSON.stringify(name) + ')',
      '  ctx.effect(() => () => globalThis.__dshTermcpFixture.disposed.push(' + JSON.stringify(name) + '))',
      '}',
    ]
    await writeFile(join(dshHalf(join(base, name)), 'index.mjs'), lines.join(String.fromCharCode(10)), 'utf8')
    // A termcp extension IS a directory with a config.toml — that is the only thing
    // `Store.List()` looks for. Without one this is not an extension at all, and the
    // dsh half next to it should not be mounted either.
    await writeFile(join(base, name, 'config.toml'), ['command = "sleep 3600"', 'mode = "pipe"', ''].join(String.fromCharCode(10)), 'utf8')
  }
  // An extension with no dsh half is termcp's business only.
  await mkdir(join(extDirs, 'quiet'), { recursive: true })
  await writeFile(join(extDirs, 'quiet', 'config.toml'), ['command = "sleep 3600"', 'mode = "pipe"', ''].join(String.fromCharCode(10)), 'utf8')

  globalThis.__dshTermcpFixture = { applied: [], disposed: [] }
  const dirCtx = stubCtx({ web: true })
  await apply(dirCtx, { host: HOST, port: Number(PORT), extensionDir: extDirs, sceneRoots: [alsoLocal] })
  await sleep(1500)
  assert(globalThis.__dshTermcpFixture.applied.includes('analysis'), 'a folder with a dsh half is mounted')
  assert(globalThis.__dshTermcpFixture.applied.includes('far'), 'a second root is scanned too')

  const dirScenes = (await statusOf(dirCtx)).scenes.map((s) => s.ext).sort()
  assert(dirScenes.join() === 'analysis,far', 'and the drawer shows both, without an ext for `quiet`')

  // The folder goes away, as an uninstall would. NOTHING IS WATCHING THE DIRECTORY, so
  // the removal is noticed by the next pass — and the pass is the status read, which is
  // what an open card does. Asserting without it would be asserting on a timer this
  // plugin no longer has.
  await rm(dshHalf(join(extDirs, 'analysis')), { recursive: true, force: true })
  await statusOf(dirCtx)
  await sleep(1800)
  assert(globalThis.__dshTermcpFixture.disposed.includes('analysis'), 'removing the folder unmounts it')
  await dirCtx.unload()

  // ── the operator's own config overrides one folder and adds another ───────
  globalThis.__dshTermcpFixture = { applied: [], disposed: [] }
  const overCtx = stubCtx({ web: true })
  await apply(overCtx, {
    host: HOST,
    port: Number(PORT),
    extensionDir: extDirs,
    // `far` is what a remote deployment looks like: the dsh half is an installed
    // package named here, because the extension directory on the other machine has
    // code this process cannot import.
    scenes: [{ name: 'far', session: 'far-inbox', plugins: [{ name: './test-fixture.mjs', config: { id: 'd' } }] }],
  })
  await sleep(1500)
  assert(globalThis.__dshTermcpFixture.applied.includes('d'), 'config.scenes supplies a mount the folders cannot')
  const farScene = (await statusOf(overCtx)).scenes.find((s) => s.ext === 'far')
  assert(farScene?.session === 'far-inbox', 'and its routing replaces the folder default')
  await overCtx.unload()

  // ── two passes overlapping at an await ────────────────────────────────────
  //
  // Node has no parallel threads, so the danger is not a race — it is a yield point. Two
  // passes can be inside `reconcile` at once (a `term` call and an `ext_state` arrive 50 ms
  // apart), and `importModule` awaits. A second pass that enters the mount loop in that
  // window must not mount a second copy of the same plugin: the first fiber would have no
  // owner and would never be disposed.
  //
  // The fixture's module has a top-level `await`, so its import genuinely yields — and it
  // is slow enough that a pass arriving 300 ms later lands inside it. That is the real
  // overlap: the startup `tick()` is called directly, and everything after it goes through
  // the 250 ms debounce, so a pass that takes longer than the debounce window meets the
  // next one in the middle.
  globalThis.__dshTermcpFixture = { applied: [], disposed: [] }
  const slowDir = join(root, 'slow')
  await mkdir(join(slowDir, 'slow-plugin'), { recursive: true })
  await writeFile(
    join(slowDir, 'slow-plugin', 'index.mjs'),
    [
      'await new Promise((r) => setTimeout(r, 900))',
      'export const name = "slow"',
      'export function apply(ctx) {',
      '  globalThis.__dshTermcpFixture.applied.push("slow")',
      '  ctx.effect(() => () => globalThis.__dshTermcpFixture.disposed.push("slow"))',
      '}',
    ].join('\n'),
    'utf8',
  )
  const slowCtx = stubCtx({ web: true })
  await apply(slowCtx, {
    host: HOST,
    port: Number(PORT),
    extensionDir: join(root, 'no-such-dir'),
    scenes: [{ name: 'slow', plugins: [{ name: join(slowDir, 'slow-plugin', 'index.mjs') }] }],
  })
  // `apply` returned with the startup pass still inside its 900 ms import. Poking now fires
  // the debounced pass at ~300 ms — inside the first one.
  const slowRoute = slowCtx.webServer.routes.find((r) => r.path === '/dsh-termcp/status')
  slowRoute.handler({ method: 'GET' }, { writeHead: () => {}, end: () => {} })
  await sleep(2000)

  assert(
    globalThis.__dshTermcpFixture.applied.filter((x) => x === 'slow').length === 1,
    'overlapping passes mount a plugin once',
    `applied: ${globalThis.__dshTermcpFixture.applied.join(',')}`,
  )
  await slowCtx.unload()
  await sleep(100)
  assert(
    globalThis.__dshTermcpFixture.disposed.filter((x) => x === 'slow').length === 1,
    'and the one instance is disposed on unload',
    `disposed: ${globalThis.__dshTermcpFixture.disposed.join(',')}`,
  )

  await rm(root, { recursive: true, force: true })
} finally {
  await delExt()
}

if (failed) process.exitCode = 1
else console.log('ok — mount loop verified')
