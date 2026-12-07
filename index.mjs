// dsh-termcp — termcp as a native dsh tool, plus a control channel in both directions.
//
// ONE CHILD PROCESS, THREE USES. `termcp daemon stdio` is spawned once. Over that
// pipe this plugin does three things, and they are the whole of it:
//
//   1. tools/list → one ctx.tools.register per tool. termcp's surface is one tool,
//      `term`, so the model gets `term` and nothing else.
//   2. `termcp/subscribe {ext:"*"}` → every frame a termcp extension sends on its
//      own, and every state change, arrives as a notification here. Frames go to
//      the agents; anything that says the extension set moved triggers a remount.
//   3. The mount list a termcp extension declares → ctx.plugin(), and dispose on
//      the way back out.
//
// THE PROTOCOL IS mcp.mjs. It is not a general MCP client and must not become one:
// the four verbs it implements are the four this file asks for.
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { McpStdio } from './mcp.mjs'
import { routeNotification, messageFor } from './events.mjs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { appendFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse as parseToml } from 'smol-toml'
import { readScenes, readScenesFromManifests, readScenesFromTermcp, listExtensionNames, termBody, overlayScenes, mountsFromScenes, sceneFor } from './scenes.mjs'
import { createRouter } from './sessions.mjs'
import { mountCollecting } from './bridge.mjs'
import { listen } from './bridge-server.mjs'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

const require = createRequire(import.meta.url)

export const name = 'termcp'
export const inject = ['tools', 'agents']

// The wrapper that picks and downloads the right termcp build for this machine: the
// same file `npx @open-mcp-ai/termcp` runs. Spawned with this process's node so a
// launch needs no PATH lookup, no npx, and no shell — on Windows `npx` is a .cmd,
// which Node refuses to spawn without a shell and which would cost 3.4 s of npm
// bootstrap before the first byte of termcp's own output.
const WRAPPER = require.resolve('@open-mcp-ai/termcp/bin/termcp.js')

const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_PORT = 18765
// Cordis reuses the fiber on restart. Carry backoff across short-lived bridges,
// but not across distinct plugin installations.
const retryDelay = new WeakMap()
// Where termcp keeps its extensions, and therefore where a dsh half is looked for.
const fwd = (p) => p.split(String.fromCharCode(92)).join('/')
const BRIDGE_RELAY = join(dirname(fileURLToPath(import.meta.url)), 'bridge-stdio.mjs')
const BRIDGE_EXT = 'dsh-bridge'
// How often the bridge asks whether its own extension is still running. Slower than the
// mount poll: this is a repair check, not a discovery one, and `get ext` costs a call.
const HEALTH_INTERVAL_MS = 15000
const DEFAULT_EXTENSIONS_DIR = join(homedir(), '.termcp', 'extensions')

/** Where the browser half reads this plugin's live state. */
const STATUS_PATH = '/dsh-termcp/status'

/** termcp's MCP surface is exactly one tool. */
const TERM_TOOL = 'term'

// WHAT THE MODEL IS TOLD. Deliberately shorter than termcp's own server instructions
// (1793 bytes on every request): the DSL is self-describing — an empty `cmd` returns
// the guide, `help` every directive — so a model that needs the vocabulary asks for
// it and pays once, instead of every request paying for all of it.
//
// THE SECOND PARAGRAPH IS THE ONE THING THE DSL CANNOT TELL YOU. Everything else can
// be discovered from `help`; that an MCP server is reachable at all, and that a handle
// is not a name, cannot. Both cost a wrong turn to learn, and the sentences below are
// those turns written down.
const TERM_DESCRIPTION = `Run one termcp command and return what it reads back.

\`cmd\` is a termcp DSL line: a terminal session, a file, a port forward, or an MCP
peer mounted by the host. \`cmd: ""\` returns the guide, \`cmd: "help"\` lists every
directive, \`cmd: "help <directive>"\` one directive's shape.

MCP servers are registered in termcp as *extensions*, and they are reached through
this tool rather than through their own tools. \`ls ext\` lists them as three columns —
name, status, handle — and a \`-\` in the handle column means it has not started.
\`get <handle> tools\` lists a running extension's tools; \`call <handle> <tool>\` invokes
one, with its arguments in \`args\`, as in \`args: [{"path": "…"}]\`. The arguments travel
beside the command, never inside it: a tool call is data, and JSON on the line is refused.
The handle is minted per session and changes, so run \`ls ext\` first rather than reusing
an address from earlier in the conversation.

\`run\` is one raw shell line for the current session, entering the DSL as a value
rather than being parsed by it.`

const TERM_PARAMETERS = {
  type: 'object',
  properties: {
    cmd: { type: 'string', description: 'A termcp DSL line. Empty returns the guide.' },
    run: { type: 'string', description: 'One raw shell line, not parsed as DSL.' },
    args: {
      type: 'array',
      description:
        'Payload for a `call`: one object, the tool arguments. Sent beside the cmd, never written into it.',
      items: { type: 'object' },
    },
    vars: {
      type: 'object',
      description: 'Named values a cmd can reference as `$F`. Same rule: data, not text.',
    },
    timeout: { type: 'number', description: 'Seconds to wait for the reply.' },
    encoding: { type: 'string', description: 'Charset of the bytes being read, e.g. gbk.' },
  },
  required: [],
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} [config]
 * @param {string} [config.host]
 * @param {number} [config.port]
 * @param {string[]} [config.args]      extra argv for the bridge (`termcp stdio` or `daemon stdio`)
 * @param {string} [config.endpoint]    a full http(s) URL of a termcp that is already running,
 *                                      on this machine or another. When set, nothing is launched.
 * @param {boolean} [config.mount]      read extension folders and mount plugins (default true)
 * @param {string[]} [config.sceneRoots] extra extension directories to scan
 * @param {object} [config.bridge]        expose mounted plugins' tools to termcp
 * @param {'stdio'|'http'|'both'|'off'} [config.bridge.mode]  default 'stdio'
 * @param {number} [config.bridge.port]   endpoint port; 0 = ephemeral (default)
 * @param {string} [config.bridge.host]   address to bind; default loopback only
 * @param {string} [config.bridge.url]    the URL termcp should dial, for http mode
 * @param {string} [config.bridge.name]   the extension name to create (default 'dsh-bridge')
 * @param {string} [config.bridge.token]  bearer token the endpoint requires
 */
export function apply(ctx, config = {}) {
  const host = config.host ?? DEFAULT_HOST
  const port = config.port ?? DEFAULT_PORT
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`dsh-termcp: port must be an integer 1-65535, got ${JSON.stringify(port)}`)
  }

  // The harness swallows `logger.info` in a headless boot, which is exactly the boot you
  // most need the mount decisions from. `DSH_TERMCP_DEBUG=<path>` mirrors both channels to
  // a file; without it nothing is written anywhere new.
  const debugPath = process.env.DSH_TERMCP_DEBUG
  const trace = (level, text) => {
    if (!debugPath) return
    try {
      appendFileSync(debugPath, `${new Date().toISOString()} ${level} ${text}\n`)
    } catch {}
  }
  const log = (text) => {
    trace('info', text)
    ctx.logger?.info?.(`[termcp] ${text}`)
  }
  const warn = (text) => {
    trace('warn', text)
    ctx.logger?.warn?.(`[termcp] ${text}`)
  }

  // TWO SOURCES, ONE LIST, AND THE SECOND ONLY EXISTS FOR WHAT THE FIRST CANNOT REACH.
  //
  //   folders   `<ext>/dsh/index.mjs` under every extension directory this process can
  //             read — the whole configuration for a normal install
  //   config    this plugin's own YAML, by name — for a deployment whose dsh half is an
  //             installed package, or whose ext half lives on another machine
  //
  // Scenes here are validated immediately and throw on a typo: this is the operator's
  // own file. Folders are read on every reconcile and warn instead, because a directory
  // that is not there yet is the ordinary state of a machine between two install steps.
  const inlineScenes = readScenes(config)
  const roots = sceneRootsFrom(config)
  // WHICH HALF OWNS THE EXTENSION DIRECTORY. A loopback endpoint is this machine, so the
  // folder scan is both cheaper and better (it yields a real path to `import`); anything
  // else is another host, where there is nothing to scan.
  const remote = config.endpoint !== undefined && !isLocalEndpoint(config.endpoint)

  const mounted = new Map() // plugin name → { fiber }
  /** Extensions this plugin has already asked termcp to apply, so it asks once each. */
  const nudged = new Set()
  /** A remote extension's config.toml, fetched once per name — see readScenesFromTermcp. */
  const seen = new Map()
  /**
   * WHERE A MOUNTED PLUGIN'S TOOLS GO.
   *
   * Not dsh's tool list: that is what the model is told about, and it grows by one
   * schema per tool on every request. A plugin mounted for its behaviour usually brings
   * tools the model should reach through `term` and not pay for up front — so the plugin
   * is mounted with a `tools` that collects, and everything else on its ctx is the real
   * harness. The map is the bridge's whole state; bridge-server.mjs serves it.
   */
  const bridged = new Map()
  /**
   * The bridge as the drawer sees it. Mutated in place by the bridge effect, read by the
   * status route — a live object rather than a callback because the route is a request,
   * not a subscription, and it must see the state as of now.
   */
  const bridgeFacts = { state: config.bridge?.mode === 'off' ? 'off' : 'starting' }
  /**
   * The scene list as of the last reconcile.
   *
   * The drawer reads this. It is a copy of what the mount loop decided, not a second
   * derivation of it, so the diagram cannot disagree with what is loaded — and it is
   * mutable because the folders are: a scene can appear while the plugin is running.
   * @type {import('./scenes.mjs').Scene[]}
   */
  let scenes = []
  // Two facts the status card reports and nothing else needs: whether the handshake
  // finished and whether the uplink is listening. Kept as plain booleans rather than
  // inferred from the promise, because "settled" and "succeeded" are not the same.
  let connected = false
  let subscribed = false
  /** Assigned below; the notification handler calls it by name. */
  let resync = () => {}

  // Delivery into named sessions.
  //
  // `agents` is required (declared above) and read at use time. `sessionPersistence` is
  // OPTIONAL and comes through `ctx.inject`: without it a session cannot be brought
  // back, but mounting and live delivery still work, and a deployment that never
  // installs persistence must not be a deployment this plugin refuses to load in.
  let persistence
  const router = createRouter({
    get agents() {
      return ctx.agents
    },
    // The model a session created from a scene runs on. Read through `get` rather than
    // declared in `inject`: this is optional composition, and a deployment with no
    // default-model service must still load this plugin. Without a selection the agent is
    // created fine and then fails its first prompt assembly on a `{{model}}` variable.
    get defaultModel() {
      return ctx.get?.('agentDefaultModel')
    },
    get persistence() {
      return persistence
    },
    log,
    warn,
  })
  ctx.effect(
    () => {
      const fiber = ctx.inject(['sessionPersistence'], (persistCtx) => {
        persistence = persistCtx.sessionPersistence
        persistCtx.effect(
          () => () => {
            persistence = undefined
          },
          'dsh-termcp.persistenceBinding',
        )
      })
      return () => fiber.dispose()
    },
    'dsh-termcp.optionalPersistence',
  )
  ctx.effect(() => () => router.dispose(), 'dsh-termcp.router')

  // The card's data source. `webServer` is optional like persistence: a headless boot
  // has no browser to serve, and this plugin must still mount there.
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(
      () =>
        webCtx.webServer.register({
          kind: 'exact',
          path: STATUS_PATH,
          handler: (req, res) => {
            // SOMEBODY IS LOOKING, SO THIS IS WHEN THE FOLDERS ARE READ.
            //
            // One of four triggers, and there is no timer: the start, an `ext_state` from
            // termcp, a `term` call, and this one. A card that is open is a person
            // watching, which is a good moment to notice a folder that appeared on disk —
            // and the same doctrine as termcp's own: the read that finds the gap closes it,
            // rather than
            // a clock that guesses when to look. The reply is the last pass's snapshot; the
            // pass this starts lands in the next one.
            resync()
            const body = JSON.stringify(
              statusSnapshot({ host, port, connected, subscribed, mounted, scenes, fiber: ctx.fiber, bridge: bridgeFacts, tools: bridged.size }),
            )
            res.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              // The card polls this while it is open; a cached copy would be a lie.
              'cache-control': 'no-store',
            })
            res.end(body)
          },
        }),
      'dsh-termcp: status route',
    )
  })

  const fiber = ctx.fiber
  let disposed = false
  let retryTimer
  let connectedAt
  const client = new McpStdio({
    command: process.execPath,
    args: termcpArgv({ endpoint: config.endpoint, host, port, args: config.args }),
    onNotification: (note) => receive(ctx, note, { resync: () => resync(), router, get scenes() { return scenes }, warn }),
    onClose(reason) {
      connected = subscribed = false
      if (disposed) return
      const stable = connectedAt !== undefined && Date.now() - connectedAt >= 30_000
      const delay = stable ? 1000 : (retryDelay.get(fiber) ?? 1000)
      retryDelay.set(fiber, Math.min(delay * 2, 30_000))
      warn(`disconnected: ${reason}; reconnecting in ${delay} ms`)
      // Recreate all connection-owned effects: the subscription, tool, mounts and
      // reverse bridge belong to the old session. Never replay an in-flight call.
      retryTimer = setTimeout(() => {
        if (!disposed) void fiber.restart().catch((err) => warn(`restart failed: ${err.message}`))
      }, delay)
      retryTimer.unref?.()
    },
  })

  // The connection is an effect: disposing this plugin closes the child, and with it
  // every registration made from this client. Nothing survives an unload.
  ctx.effect(() => () => {
    disposed = true
    clearTimeout(retryTimer)
    client.close()
  }, 'dsh-termcp.connection')

  // ONE PROMISE FOR THE HANDSHAKE, awaited by the tool, the mount pass and the
  // subscription so none of them runs against an uninitialized server.
  const ready = (async () => {
    const init = await client.start()
    connected = client.alive
    connectedAt = Date.now()
    log(`connected to ${init.serverInfo?.name ?? 'termcp'} ${init.serverInfo?.version ?? ''}`.trim())
    return init
  })()
  ctx.effect(
    () => () => void ready.catch(() => {}),
    'dsh-termcp.handshake',
  )

  // LAZY, because the mount effect below is what assigns `resync` — the tool is registered
  // before it, and a captured value would be the no-op this variable starts as.
  ctx.effect(() => registerTerm(ctx, client, ready, { resync: () => resync() }), 'dsh-termcp.tool')

  if (config.mount !== false) {
    const tick = async () => {
      try {
        await ready
        if (!client.alive) return
        await reconcile(ctx, client, mounted, inlineScenes, { roots, remote, nudged, seen }, { log, warn, see: (list) => { scenes = list }, bridged })
      } catch (err) {
        warn(`mount pass failed: ${err?.message ?? err}`)
      }
    }
    // Debounced: one template save can produce a burst of state transitions, and
    // only the end state matters.
    resync = debounce(() => void tick(), 250)

    ctx.effect(() => {
      void tick()
      // NO TIMER. A folder appearing on disk is not a reason to mount it.
      //
      // There WAS a five-second one, and its job was to notice a dsh half that termcp
      // could not announce. Three things made it unnecessary, and none is a matter of
      // taste:
      //
      //   termcp now pushes `ext_state` for a status that changed, not only for a channel
      //   that ended (it used to publish from the extension endpoint's pump, which exists
      //   only while a client is attached — so a subscriber heard nothing).
      //
      //   a folder written by hand is reconciled by termcp on the first read of it, so it
      //   no longer sits in `probing` for ever waiting for somebody to say `--apply`.
      //
      //   and the fourth trigger below — a `term` call — is a read that happens in every
      //   deployment, headless included. A clock was guessing when to look; this is the
      //   model looking.
      //
      // What is left is the honest case: a folder that appears while this runs and that
      // nothing announces is mounted on the next pass, and the passes are the ones that
      // have a reason — the start, an `ext_state`, a `term` call, or a look at the card. A
      // file being written is not a document yet; the same is true of a directory being
      // populated, and a timer cannot tell the half-second between them from the finished
      // thing.
      return () => {
        for (const { fiber } of mounted.values()) Promise.resolve(fiber?.dispose?.()).catch(() => {})
        mounted.clear()
      }
    }, 'dsh-termcp.mount')
  }

  // The uplink. Subscribed once after the handshake; `termcp/subscribe` replays
  // nothing, so this is where the listening starts and nothing before it is seen.
  // A FAILED HANDSHAKE MUST NOT TAKE THE HARNESS WITH IT. `ready` rejects when termcp
  // cannot be reached, and every derived promise needs its own handler: `await ready` and
  // `ready.then(…)` each make a new one, and an unhandled rejection ends the process. This
  // effect had no handler, so pointing the plugin at an unreachable endpoint killed dsh
  // instead of reporting a plugin that could not connect.
  ctx.effect(
    () =>
      void ready
        .then(() =>
          client.request('termcp/subscribe', { ext: '*' }).then(
            (r) => {
              subscribed = client.alive
              log(`subscribed to ${JSON.stringify(r?.subscribed ?? [])}`)
            },
            (err) => warn(`subscribe failed: ${err.message}`),
          ),
        )
        .catch((err) => warn(`subscribe skipped: ${err?.message ?? err}`)),
    'dsh-termcp.subscribe',
  )

  // THE BRIDGE'S FAR END. The collected tools become an MCP server, and termcp is told
  // to mount it — so the tools reach the model through `term`, not through dsh's tool
  // list. Two transports, because they fail differently:
  //
  //   stdio  termcp runs the relay as a child. No listening port, so it also works where
  //          there is no dsh web server (headless) and nothing has to be reachable.
  //   http   termcp dials the endpoint directly. No second process, and it is the only
  //          shape that works when termcp is on another machine.
  //
  // `create ext` and not a written config.toml: the directive writes the file AND runs
  // the reconciler, which is the whole difference — a folder dropped into a running
  // daemon sits at `probing` forever (measured, probe/late-ext.mjs).
  if (config.bridge?.mode !== 'off') {
    ctx.effect(() => {
      let stopped = false
      let endpoint
      let health
      const name = config.bridge?.name ?? BRIDGE_EXT
      // ONE ENDPOINT, TWO SHAPES. The handler does not know or care which transport the
      // caller used — the relay POSTs the same frames a remote client would — so `both`
      // is two registrations against one listener, and each is separately removable.
      const wanted = config.bridge?.mode === 'both' ? ['stdio', 'http'] : [config.bridge?.mode === 'http' ? 'http' : 'stdio']

      // A TOKEN IS REQUIRED THE MOMENT THE ENDPOINT IS NOT LOOPBACK-ONLY. Binding a real
      // address is the one case where an inbound request is not already local, and an
      // inbound request reaches every collected plugin tool. Refusing to start beats
      // starting open.
      const bindHost = config.bridge?.host ?? '127.0.0.1'
      const loopback = bindHost === '127.0.0.1' || bindHost === 'localhost' || bindHost === '::1'
      const token = config.bridge?.token
      if (!loopback && !token) {
        throw new Error(
          `dsh-termcp: bridge.host is ${bindHost}, which is reachable from other machines, and no bridge.token is set. ` +
            'The endpoint serves every collected plugin tool, so set a token or bind 127.0.0.1.',
        )
      }

      // THE BRIDGE NEEDS TERMCP ON THE SAME MACHINE, because every registration names
      // something in this filesystem: the relay's path, this node's executable, and the
      // endpoint's own address. A termcp on another host would spawn a command that does
      // not exist there, or dial a 127.0.0.1 that is its own.
      //
      // The answer to that is not a reverse tunnel — it is to run dsh-termcp on that
      // machine too, so its plugins are started there and termcp connects to them where
      // they live. Refusing here is only about the combination that cannot work: an
      // endpoint that names another host.
      if (config.endpoint !== undefined && !isLocalEndpoint(config.endpoint)) {
        throw new Error(
          `dsh-termcp: bridge.mode is ${config.bridge?.mode} but endpoint ${config.endpoint} is on another machine. ` +
            'The bridge registers the extension with paths and an address from THIS filesystem, so that termcp ' +
            'cannot run it. Run dsh-termcp on the machine termcp runs on — its plugins are then started there, ' +
            'and termcp reaches them where they live.',
        )
      }

      // WHAT THE DRAWER READS. A bridge that failed is the case worth looking at, and
      // without this the drawer shows a healthy mount list next to a model that cannot
      // reach a single tool. `state` is the one word that distinguishes them.
      const report = (patch) => Object.assign(bridgeFacts, patch)
      report({ name, mode: wanted.join('+'), state: 'starting' })

      const register = async () => {
        await ready
        if (stopped) return
        endpoint = await listen({
          port: config.bridge?.port ?? 0,
          host: bindHost,
          token,
          tools: () => bridged,
          log: (line) => log(`bridge: ${line}`),
        })
        if (stopped) return endpoint.close()

        const url = config.bridge?.url ?? endpoint.url
        report({ endpoint: endpoint.url, dialled: url })
        log(`bridge endpoint ${endpoint.url} (${bridged.size} tool(s) collected)`)

        // A RESTART IS THE NORMAL CASE. termcp outlives dsh, so on the second start the
        // extension already exists and its relay points at an endpoint that is gone.
        // `create ext` answers 409 for a taken name, so the stale one goes first.
        // EVERY NAME THIS BRIDGE COULD HAVE USED, because the previous run may have been
        // configured differently: switching `both` to `http` leaves the stdio half behind,
        // `resident` so it never goes away, holding a relay into a dead endpoint. A
        // dispose that never ran (SIGKILL, crash) leaves the same wreckage.
        for (const stale of [name, `${name}-stdio`, `${name}-http`]) {
          await client.call(TERM_TOOL, { cmd: `rm ext ${stale}` }).catch(() => {})
        }

        for (const transport of wanted) {
          // `both` needs two names, or the second create would answer 409 against the first.
          const extName = wanted.length > 1 ? `${name}-${transport}` : name

          // ONE DOCUMENT, ONE WRITE. termcp's extension grammar no longer has a field flag:
          // `--command`, `--url`, `--args`, `--headers`, `--mode`, `--enabled` and the rest
          // were removed, because a config.toml written field by field cannot keep the
          // author's comments and key order — and a document is written whole. What is left
          // is `--template`, which takes the TOML itself (or `@path`).
          //
          // The document travels as DATA (`$1` + `args`), never inlined: the line is split
          // into words before anything reads it, so TOML pasted into the command would lose
          // its quotes on the way in.
          const made = await client.call(TERM_TOOL, {
            cmd: `create ext ${extName} --template $1`,
            args: [bridgeTemplate({ name: extName, transport, url, token })],
          })
          if (made?.isError) throw new Error(String(made.content?.[0]?.text ?? 'create ext failed').split('\n').slice(0, 3).join(' '))


          // DIALING IS A SECOND STEP, and only for http: a spawned extension's channel comes
          // up with its process, but a `--url` extension is a session with no connection on
          // it until `open ext` makes one — and without that the tools are unreachable, with
          // nothing in the listing to say so.
          if (transport === 'http') {
            const dialled = await client.call(TERM_TOOL, { cmd: `open ext ${extName}` })
            if (dialled?.isError) throw new Error(String(dialled.content?.[0]?.text ?? 'open ext failed').split('\n').slice(0, 3).join(' '))
          }
        }
        report({ extensions: extNames })
        log(`mounted ${extNames.join(', ')} in termcp (${wanted.join('+')})`)
        report({ state: 'mounted' })

        // THE BRIDGE'S OWN EXTENSION CAN DIE, and nothing announces it. Its relay is a
        // separate process; a killed one leaves `ls ext` reporting `available` with a
        // handle that answers `process has exited` to every call — and every tool the
        // model has, it reaches through this extension. `open ext` respawns it and mints
        // a new handle, so the repair is one line; knowing it is needed is the hard part.
        //
        // A timer rather than a subscription because termcp's `ext_state` is only
        // published when an extension's channel *ends*, and a channel is only read when
        // something has attached to it — which is the report filed against termcp, not
        // something to wait for here.
        health = setInterval(() => void checkHealth(), HEALTH_INTERVAL_MS)
      }

      const extNames = wanted.map((transport) => wanted.length > 1 ? `${name}-${transport}` : name)
      const checkHealth = async () => {
        if (stopped || !client.alive) return
        for (const extName of extNames) {
          try {
            const body = termBody(await runTerm(client, `get ext ${extName}`))
            if (!/"alive":\s*false/.test(body)) continue
            report({ state: 'reviving', error: `${extName} stopped` })
            warn(`bridge extension ${extName} is not running — reopening it`)
            await runTerm(client, `open ext ${extName}`)
            report({ state: 'mounted', error: undefined })
            log(`reopened ${extName}`)
          } catch (err) {
            // A daemon that is gone fails every one of these; the connection effect
            // reports that, so this only records that the repair did not take.
            report({ state: 'failed', error: `${extName}: ${err?.message ?? err}` })
          }
        }
      }

      void register().catch((err) => {
        const message = String(err?.message ?? err)
        report({ state: 'failed', error: message })
        warn(`bridge failed: ${message}`)
      })

      return () => {
        stopped = true
        clearInterval(health)
        report({ state: 'stopped' })
        const closing = endpoint?.close?.().catch(() => {})
        // The extensions are `resident`, so leaving them behind would leave termcp holding
        // a relay into nothing.
        for (const extName of [name, ...wanted.map((t) => `${name}-${t}`)]) {
          void client.call(TERM_TOOL, { cmd: `rm ext ${extName}` }).catch(() => {})
        }
        return closing
      }
    }, 'dsh-termcp.bridge')
  }

  // Let Cordis finish loading even on an initial transport outage: marking the
  // fiber failed would dispose the recovery timer. Tool calls still await the
  // original (rejecting) handshake.
  return ready.catch((err) => {
    warn(`handshake failed: ${err.message}`)
    client.close()
  })
}

/**
 * One live snapshot of what this plugin is doing, for its own card in the web UI.
 *
 * WHY A ROUTE AND NOT A SERVICE. The browser half is a separate plugin on the other
 * side of the page: it cannot read this closure, and inventing a typed RPC provider
 * for two counters would be a protocol for a table. A read-only exact-path route is
 * the smallest thing that crosses the boundary, and it is the same mechanism dsh's own
 * client modules use to publish their bundle table.
 *
 * EVERY EFFECT IS ALREADY LABELED — `ctx.effect(fn, 'label')` is what cordis records
 * in `fiber.getEffects()`, so "which hooks did this register, and how many" is a read
 * of the framework's own ledger rather than a second bookkeeping system that could
 * disagree with it.
 *
 * @param {object} facts
 * @param {string} facts.host
 * @param {number} facts.port
 * @param {boolean} facts.connected
 * @param {boolean} facts.subscribed
 * @param {Map<string, { fiber?: any }>} facts.mounted
 * @param {import('./scenes.mjs').Scene[]} facts.scenes
 * @param {any} facts.fiber this plugin's own fiber
 * @param {{ state: string, name?: string, mode?: string, endpoint?: string, dialled?: string, error?: string }} facts.bridge
 * @param {number} facts.tools  how many plugin tools are collected right now
 */
function statusSnapshot({ host, port, connected, subscribed, mounted, scenes, fiber, bridge, tools }) {
  const labels = (node) => [node?.label ?? '', ...(node?.children ?? []).flatMap(labels)].filter(Boolean)

  const mountedRows = []
  for (const [name, entry] of mounted) {
    let effects = []
    try {
      effects = (entry.fiber?.getEffects?.() ?? []).flatMap(labels)
    } catch {
      // A fiber being torn down has no ledger to read. Reporting "no effects" for the
      // moment it disappears is honest; throwing out of a status request is not.
    }
    mountedRows.push({ name, effects })
  }

  // This plugin's own labels, minus the ones whose whole job is to be reported.
  let own = []
  try {
    own = (fiber?.getEffects?.() ?? []).flatMap(labels)
  } catch {}

  return {
    connection: { host, port, connected, subscribed },
    // ONE ROW PER EXT, because a scene IS an ext: its name is the extension's name, and
    // the session is where that extension's events land. `session` is null when the
    // scene named none, which is a different fact from naming one.
    scenes: scenes.map((scene) => ({
      ext: scene.name ?? '',
      session: scene.session ?? null,
      plugins: (scene.plugins ?? []).map((plugin) => plugin.name),
    })),
    mounted: mountedRows,
    // THE BRIDGE, because a mount list alone cannot tell you whether any of it is
    // reachable. `state` is the answer: `mounted` means termcp accepted the extension,
    // `failed` carries the reason, and a tool count of zero next to a healthy mount is
    // the other half of the same question.
    bridge: { ...bridge, tools: tools ?? 0 },
    effects: own,
  }
}

/**
 * Register termcp's tool on the harness. The registration is the effect's disposal,
 * so the tool disappears with this plugin.
 */
/**
 * The `term` tool, and the fourth trigger for a mount pass.
 *
 * A PASS NEEDS A REASON, AND USING THE TOOL IS ONE. The other three are the start, an
 * `ext_state` from termcp, and a read of the status route — and the last two only exist
 * where there is somebody to produce them: a notification termcp chose to send, or a card
 * that is open. In a headless boot there is no card at all, so a folder copied in while the
 * harness runs would wait for a restart.
 *
 * This is the same doctrine as termcp's own: the read that finds the gap closes it. A model
 * calling `term` is a read of the world termcp lives in, and it is the one read that is
 * guaranteed to happen in a headless deployment.
 *
 * NOT RECURSIVE: the mount pass calls the client directly (`runTerm`), never this tool.
 */
function registerTerm(ctx, client, ready, { resync } = {}) {
  return ctx.tools.register({
    name: TERM_TOOL,
    description: TERM_DESCRIPTION,
    parameters: TERM_PARAMETERS,
    output: {
      // The canonical value is termcp's text. The MCP envelope stays inside
      // execute(): a model made to read `{content:[{type:"text",text:…}]}` pays for
      // a protocol it never speaks.
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      await ready
      const text = await runTerm(client, args?.cmd, args, exec.signal)
      resync?.()
      return text
    },
  })
}

/**
 * One server-initiated frame, handed to whoever it belongs to.
 *
 * The routing decision lives in events.mjs because it is the part worth reading and
 * testing on its own; this function only acts on it: put the message in front of a
 * session or in front of every agent, and ask for a remount when the extension set
 * may have moved.
 */
function receive(ctx, note, { resync, router, scenes, warn }) {
  const routed = routeNotification(note)
  if (routed.kind === 'ignore') return

  // A PEER SPEAKING IS A MESSAGE. A STATE TRANSITION IS NOT.
  //
  // `notifications/termcp/ext_state` used to fire only when an extension's channel ended
  // and somebody was attached to it, so injecting it cost nothing and carried the one fact
  // worth having: "the peer is gone". It now fires for every transition of every extension
  // — subscribing to `*` alone produced five frames (`unavailable`, `available`, `idle`, …)
  // — and injecting those would put a line in a session, or in EVERY session when the
  // extension named none, for each one. The mount ledger is where wiring state belongs; a
  // model does not need to be told that an extension became available.
  //
  // So state only remounts. If a scene ever needs to hear that its own extension ended,
  // that is one condition on `params.state` below, not a return to injecting all of them.
  if (routed.kind === 'state' || routed.kind === 'changed') {
    resync()
    return
  }

  if (routed.kind !== 'peer') return

  // dsh's own factory mints this with randomUUID, and its inbox refuses two pending
  // messages that share an id — so the identity has to be a fresh one per frame, not
  // a counter that resets with the process.
  const message = messageFor(routed, randomUUID())
  const scene = sceneFor(scenes, routed.extension)

  if (scene?.session) {
    // A named session: one inbox, whether it is running or has to be brought back.
    // Not awaited — a notification handler must not hold up the next frame, and a
    // session that takes a second to resume is not a reason to stall the pipe.
    void router
      .deliver(scene.session, message, { cwd: scene.cwd, create: scene.createSession })
      .then((how) => {
        if (how === 'skipped') warn(`event for ${routed.extension} had no session to go to`)
      })
      .catch((err) => warn(`delivering to ${scene.session}: ${err?.message ?? err}`))
  } else {
    // No session declared: the event belongs to whoever is already listening.
    router.broadcast(message)
  }
}

/** @param {unknown} result an MCP tools/call result */
function textOf(result) {
  return (result?.content ?? []).map((block) => block.text ?? '').join('')
}

/**
 * One `term` line, run from inside the plugin, answered as text.
 *
 * The envelope handling lives here so the tool and the scene reader cannot disagree about
 * what a refusal is: a tool that failed is an MCP *result* with `isError`, not a JSON-RPC
 * error, so a caller that reads the text without checking it turns a refusal into output
 * it can work with.
 *
 * @param {McpStdio} client
 * @param {string} cmd
 * @param {Record<string, unknown>} [extra]  `args` / `vars`, for the data forms
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>}
 */
async function runTerm(client, cmd, extra, signal) {
  const result = await client.call(TERM_TOOL, { cmd, ...(extra ?? {}) }, signal)
  const text = textOf(result)
  if (result?.isError) throw new Error(text || `termcp refused: ${cmd}`)
  return text
}

/** Every extension directory this process reads its dsh halves from. */
function sceneRootsFrom(config) {
  const extra = Array.isArray(config.sceneRoots) ? config.sceneRoots : []
  for (const root of extra) {
    if (typeof root !== 'string' || !root.trim()) {
      throw new Error(`dsh-termcp: sceneRoots must be a list of directory paths, got ${JSON.stringify(root)}`)
    }
  }
  return [config.extensionDir ?? DEFAULT_EXTENSIONS_DIR, ...extra.map((r) => r.trim())]
}

/**
 * The scenes that exist right now: the folders, plus whatever the operator named.
 *
 * Read fresh on every pass rather than cached, because a folder appearing between two
 * passes is the whole reason this is a scan and not a value computed once.
 */
async function loadScenes(client, inline, { roots, remote, nudged, seen }, warn) {
  let found
  if (remote) {
    // THE EXTENSION DIRECTORY IS ON ANOTHER HOST, so the only listing and the only file
    // reader are termcp's own. Reading this machine's `~/.termcp/extensions` here would
    // mount a set of scenes that has nothing to do with the daemon being talked to —
    // usually none, which looks exactly like a machine with no extensions installed.
    found = await readScenesFromTermcp({ call: (cmd) => runTerm(client, cmd), parse: parseToml, warn, seen })
  } else {
    found = []
    for (const root of roots) found.push(...(await readLocalManifests(root, warn)))

    // TELL TERMCP, AND LET IT ANNOUNCE. termcp does not watch its extension directory: a
    // folder written by hand raises no event. It IS reconciled by the first read of it —
    // `ls ext` would do it — but that reads every extension on the machine to start one,
    // and a verb that says what it does beats a read that hides it. `--apply` is that verb
    // (`edit ext <n> --apply` → the reconciler's retry, which re-reads the document and
    // changes no configuration), and it is the door termcp's own source says exists for
    // exactly this caller: a file-write caller that never went through the store.
    //
    // ONE PER EXTENSION THIS PLUGIN ACTUALLY WANTS, ONCE, and then termcp pushes
    // `ext_state` to everybody — including this plugin, whose `receive()` reconciles on it.
    for (const scene of found) {
      if (nudged.has(scene.name)) continue
      nudged.add(scene.name)
      await runTerm(client, `edit ext ${scene.name} --apply`).catch(() => {
        // Not a valid extension on termcp's terms — a warning from the reader already said
        // why, and the dsh half is still mounted for its behaviour.
      })
    }
  }
  // A name in two roots is one scene: the first root wins, because the later one would
  // otherwise be a second answer to the same question.
  const halves = [...new Map(found.map((scene) => [scene.name, scene])).values()]

  try {
    return overlayScenes(halves, inline)
  } catch (err) {
    // Two sources that each pass can still disagree; the folders are the discoverable
    // half, so a disagreement costs the operator's override rather than every mount.
    warn(`${err?.message ?? err} — ignoring config.scenes this pass`)
    return halves
  }
}

/**
 * The scenes one extension directory declares, read from each extension's own
 * `config.toml`.
 *
 * THE MANIFEST IS termcp's FILE, and the `[dsh]` table inside it is this plugin's half
 * of it. Reading the same file termcp reads is what makes the extension folder a
 * complete package: copy it to another machine and the dsh half arrives with it,
 * because nothing about the wiring lived on this side.
 */
async function readLocalManifests(root, warn) {
  let entries
  try {
    // `withFileTypes`, because the reader has to tell a directory from a file — the
    // default returns bare names.
    entries = await readdir(root, { withFileTypes: true })
  } catch (err) {
    // A root that is not there is a machine with no extensions installed, not a fault.
    if (err?.code !== 'ENOENT') warn(`cannot read ${root}: ${err?.message ?? err}`)
    return []
  }

  return readScenesFromManifests({
    names: entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name),
    readConfig: (name) => readFile(join(root, name, 'config.toml'), 'utf8'),
    // The convention: a `dsh/index.mjs` with no `[dsh]` table means exactly this one
    // plugin. It is the default value of `plugins`, not a second mechanism.
    hasConvention: (name) => stat(join(root, name, 'dsh', 'index.mjs')).then((s) => s.isFile()),
    // A relative spec is the extension's own file; anything else is a package on this
    // machine. Locally the file that is already there IS the module — nothing is copied.
    resolve: async (name, spec) => (spec.startsWith('.') ? join(root, name, spec) : spec),
    parse: parseToml,
    warn,
  })
}

/**
 * Reconcile the mounted set against what termcp's extensions ask for.
 *
 * Idempotent on purpose: it is called at startup, on every notification, and by the
 * poll. Running it twice in a row does nothing the second time.
 */
async function reconcile(ctx, client, mounted, inline, { roots, remote, nudged, seen }, { log, warn, see, bridged }) {
  const current = await loadScenes(client, inline, { roots, remote, nudged, seen }, warn)
  if (!client.alive) return // this pass may belong to the fiber being replaced
  see(current)

  // NOTHING HERE ASKS TERMCP WHETHER AN EXTENSION IS ALIVE, and that is deliberate. A dead
  // extension still has a dsh half worth mounting — its tools reach the model through the
  // bridge, not through that extension's channel — so its death costs only its events,
  // which is the thing you notice by using it. Asking costs one `get ext` round trip per
  // extension per pass to produce a log line, and the folder scan already tells this pass
  // everything it acts on. The bridge's own extension is the exception: when that one dies
  // the model cannot reach any tool at all, so it is checked where it is mounted.
  const { want, clashes } = mountsFromScenes(current)
  for (const clash of clashes) warn(`scene clash: ${clash}`)

  for (const [name, entry] of mounted) {
    if (!want.has(name)) {
      Promise.resolve(entry.fiber?.dispose?.()).catch((err) => warn(`unmounting ${name}: ${err?.message ?? err}`))
      mounted.delete(name)
      log(`unmounted ${name}`)
    }
  }

  for (const [name, wantIt] of want) {
    if (mounted.has(name)) continue
    // RESERVE BEFORE AWAITING, because `importModule` yields.
    //
    // Node has no parallel threads, so nothing here runs at the same time — but `await` is
    // a yield point, and a second pass can enter this loop in that window. It would see the
    // name still absent, import the plugin again, and mount a second instance; the first
    // fiber then has no owner and is never disposed, so its tools and effects outlive the
    // scene. The check and the reservation have to be one uninterrupted step, which in JS is
    // simply running them in the same tick — the same reason the nudge above adds to
    // `nudged` before it awaits.
    const entry = { fiber: null }
    mounted.set(name, entry)
    try {
      const plugin = await importModule(name)
      if (!client.alive) return
      // The bridge: real ctx, one service redirected.
      entry.fiber = mountCollecting(ctx, plugin, wantIt.config, bridged, { log, owner: name })
      // THE SCENE WENT AWAY WHILE IT IMPORTED. Another pass unmounted it by deleting the
      // entry, and it found no fiber to dispose — so this one is the disposer.
      if (mounted.get(name) !== entry) {
        Promise.resolve(entry.fiber?.dispose?.()).catch((err) => warn(`unmounting ${name}: ${err?.message ?? err}`))
        entry.fiber = null
        continue
      }
      log(`mounted ${name}`)
    } catch (err) {
      mounted.delete(name)
      warn(`could not mount ${name}: ${err?.message ?? err}`)
    }
  }
}



/**
 * A plugin by name or by path.
 *
 * Two spellings, because the two sources produce different things: `config.scenes`
 * names an installed package, and a folder scan produces an absolute path. Node's
 * dynamic import wants a URL for the second — `import('D:/…')` is read as a bare
 * specifier with a bad scheme and fails with `ERR_UNSUPPORTED_ESM_URL_SCHEME`, a
 * message that says nothing about the actual problem.
 */
async function importModule(spec) {
  const file = isAbsolute(spec) ? pathToFileURL(spec).href : spec
  return import(file)
}

/**
 * The config.toml for one half of the bridge.
 *
 * A DOCUMENT, NOT A SET OF FLAGS. termcp's extension grammar has one write entry point and
 * it takes the file: the fields have no flags any more, because re-marshalling a file from
 * flags cannot preserve comments or key order, and a document is written whole.
 *
 * Two shapes, and the difference matters:
 *
 *   pipe   something runs. `mode = "pipe"` is REQUIRED and is silent when missing — a
 *          template with a command and no mode sits at `probing` forever.
 *   url    nothing runs here; termcp dials. No `mode`, because a mode would give the
 *          extension a byte pipe with no process behind it, and the address printed by
 *          `ls ext` would be one that never handshakes.
 *
 * `target = "internal"` keeps it on this machine, which is the only place its command and
 * relais path exist.
 *
 * @param {{ name: string, transport: 'stdio'|'http', url: string, token?: string }} opts
 * @returns {string} the TOML to store
 */
export function bridgeTemplate({ name, transport, url, token }) {
  const lines = [
    `name = "${name}"`,
    'target = "internal"',
    'enabled = true',
    'resident = true',
    'description = "dsh plugins, via the dsh-termcp bridge"',
  ]
  if (transport === 'http') {
    lines.push(`url = "${url}"`)
    if (token) lines.push('', '[headers]', `authorization = "Bearer ${token}"`)
  } else {
    lines.push(
      `command = "${fwd(process.execPath)}"`,
      'mode = "pipe"',
      // The relay and the endpoint are the process's argv; the token, when there is one,
      // is its third argument — a plain word, so it is not the quoting problem a structure is.
      `args = ["${fwd(BRIDGE_RELAY)}", "${url}"${token ? `, "${token}"` : ''}]`,
    )
  }
  return `${lines.join('\n')}\n`
}

/**
 * Whether an endpoint URL names a termcp on THIS machine.
 *
 * The bridge registers an extension whose command, relay path and endpoint are all local,
 * so it only makes sense against a termcp that shares this filesystem — the same host,
 * whatever the address or port. A loopback URL is local by definition; anything else is
 * local only when the hostname matches, and a bare IP is never assumed to be.
 *
 * Getting this wrong in the permissive direction is a mount that reports success and
 * serves nothing; getting it wrong in the strict direction refuses a deployment that
 * works. Hence: explicit, and answered by the URL rather than by the address it resolves
 * to — DNS saying `127.0.0.1` proves nothing about whose filesystem the daemon sees.
 *
 * @param {string} endpoint
 * @returns {boolean}
 */
function isLocalEndpoint(endpoint) {
  let url
  try {
    url = new URL(String(endpoint))
  } catch {
    return false
  }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0') return true
  const me = hostname()
  if (host.toLowerCase() === me.toLowerCase()) return true
  // `host` or `host.domain` on the same box: the short form is what a local profile uses.
  return me.toLowerCase().startsWith(`${host.toLowerCase()}.`)
}

/**
 * The argv that reaches termcp, for either shape of connection.
 *
 * TWO SHAPES, AND THEY ARE NOT INTERCHANGEABLE.
 *
 *   daemon stdio --host H --port P   ensure an instance answers THERE, starting one if it
 *                                   does not. The process is a SERVER it can launch, so
 *                                   `--host` is a BIND address: a non-loopback one demands
 *                                   a token, and pointing it at another machine starts a
 *                                   local instance pretending to be that machine.
 *   stdio <url>                      a client of an instance that is ALREADY running.
 *                                   Nothing is launched, and an unreachable endpoint is a
 *                                   connection error rather than a config error.
 *
 * `endpoint` selects the second, which is what a remote termcp needs. It is also why a URL
 * does not belong in `args`: `daemon stdio` takes no positional, so appending one is
 * refused with "unknown arguments" — which is what this plugin did to anyone who followed
 * the README.
 *
 * @param {{ endpoint?: string, host: string, port: number, args?: string[] }} config
 * @returns {string[]}
 */
export function termcpArgv({ endpoint, host, port, args = [] }) {
  return endpoint
    ? [WRAPPER, 'stdio', String(endpoint), ...args]
    : [WRAPPER, 'daemon', 'stdio', '--host', String(host), '--port', String(port), ...args]
}

/** Trailing-edge debounce: many signals, one pass, at the end. */
function debounce(fn, ms) {
  let timer
  return () => {
    clearTimeout(timer)
    timer = setTimeout(fn, ms)
    timer.unref?.()
  }
}
