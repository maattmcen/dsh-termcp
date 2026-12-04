// The closed loop, without dsh in the way.
//
// A plugin's tools are collected by the bridge, served over MCP, mounted by termcp as an
// extension, and reached with `term call <handle> <tool> {…}`. Nothing here is simulated
// except the `ctx` the plugin is mounted on — one `tools` and one `effect` are all the
// fixture reaches for, and cordis is what supplies them for real in dsh.
//
// Run `npm run probe:bridge`.
import { collectingTools } from '../bridge.mjs'
import { listen } from '../bridge-server.mjs'
import { rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpStdio } from '../mcp.mjs'
import { callTool } from './term.mjs'
import { bridgeTemplate } from '../index.mjs'

// Which daemon to talk to. Overridable so a probe can be pointed at a build under test.
// Which daemon to talk to. Overridable so a probe can be pointed at a build under test.
const DAEMON_PORT = process.env.TERMCP_PORT ?? 18765

const HERE = dirname(fileURLToPath(import.meta.url))
const NAME = 'zz-bridge'
const DIR = join(homedir(), '.termcp', 'extensions', NAME)
const NL = String.fromCharCode(10)
const fwd = (p) => p.split('\\').join('/')

let failed = false
const check = (ok, what, extra) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${extra === undefined ? '' : ` — ${extra}`}`)
  if (!ok) failed = true
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── the bridge's near end: a plugin, mounted on a collecting ctx ────────────
//
// The fake ctx is a miniature fiber, and it has to be: in cordis a plugin's tool
// registrations die with the plugin's fiber, so a stub that forgot that would report a
// leak on unmount that the real harness does not have.
const bridged = new Map()
const disposers = []
const tools = collectingTools(bridged, { log: (t) => console.log(`     [collect] ${t}`) })
const scopedTools = {
  ...tools,
  register(definition, options) {
    const off = tools.register(definition, options)
    disposers.push(off)
    return off
  },
}
const fakeCtx = {
  tools: scopedTools,
  effect(fn) {
    const dispose = fn()
    if (typeof dispose === 'function') disposers.push(dispose)
    return dispose
  },
  logger: { info() {}, warn() {} },
}

const fixture = await import('./bridge-fixture.mjs')
fixture.apply(fakeCtx, { tag: 'probe' })
check(bridged.size === 2, 'the plugin mounted and its tools were collected', `${bridged.size} tool(s)`)
check(disposers.length === 3, 'two registrations and one lifecycle effect', `${disposers.length} disposer(s)`)

// ── the far end: those tools, spoken as MCP ────────────────────────────────
const started = await listen({ port: 0, tools: () => bridged, log: (t) => console.log(`     [bridge] ${t}`) })
console.log(`     endpoint ${started.url}`)

// ── termcp mounts it, BY DIRECTIVE ────────────────────────────────────────
//
// Not by writing config.toml: a folder dropped into a running daemon sits at `probing`
// forever, because the reconciler that starts extensions is not watching that directory
// (measured, probe/late-ext.mjs — one minute, no change). `create ext` writes the file and
// runs the reconciler, which is the whole difference; it is also what index.mjs does.

const client = new McpStdio({
  command: process.execPath,
  args: ['node_modules/@open-mcp-ai/termcp/bin/termcp.js', 'daemon', 'stdio', '--host', '127.0.0.1', '--port', String(DAEMON_PORT)],
  onNotification: () => {},
})
await client.start()
const term = async (cmd, extra) => {
  const r = await client.call('term', { cmd, ...(extra ?? {}) })
  return { isError: r?.isError === true, text: String(r?.content?.[0]?.text ?? '') }
}

await term(`rm ext ${NAME}`).catch(() => {})
// ONE DOCUMENT, ONE WRITE. termcp's extension grammar no longer has field flags — the
// config.toml is written whole, as data (`$1` + `args`), because TOML pasted into the
// command line loses its quotes on the way in.
const made = await term(`create ext ${NAME} --template $1`, {
  args: [bridgeTemplate({ name: NAME, transport: 'stdio', url: started.url })],
})
check(!made.isError, 'termcp accepted the bridge as an extension', made.isError ? made.text.split(NL)[0] : undefined)

// The extension starts as soon as it is created, so the handle is there almost at once.
let handle
for (let attempt = 0; attempt < 25 && handle === undefined; attempt++) {
  await sleep(400)
  const listing = (await term('ls ext --all')).text
  const found = listing.match(new RegExp(`^${NAME}\\t\\w+\\t(\\S+)`, 'm'))?.[1]
  if (found && found !== '-') handle = found
}
check(handle !== undefined, 'termcp mounted the bridge as an extension', handle ?? '(no handle)')
if (handle === undefined) {
  console.log('--- what termcp listed instead ---')
  console.log((await term('ls ext --all')).text)
  console.log((await term(`get ext ${NAME}`)).text)
}

const body = (t) => t.split(NL).find((l) => l.startsWith('{')) ?? t.split(NL).slice(-1)[0]

if (handle !== undefined) {
  // ── the tools termcp sees are the plugin's ───────────────────────────────
  const tools = await term(`get ${handle} tools`)
  check(tools.text.includes('echo'), 'the plugin\'s tool is listed by termcp')
  check(tools.text.includes('fail'), 'both of them are')

  // ── a call, through the wire ─────────────────────────────────────────────
  const value = 'say "hi" — C:\\path' + NL + 'next 🪈'
  // THE ARGUMENTS ARE DATA NOW. Inline JSON on the command line is refused by this build
  // ("a frame is data, and never line text"), so the table travels beside the cmd.
  const answered = await callTool(term, handle, 'echo', { value })
  const got = answered.text.split(NL).find((l) => l.startsWith('{'))
  let echoed
  try {
    echoed = JSON.parse(got)?.echoed
  } catch {}
  check(echoed === value, 'a call reaches the plugin and its value survives', JSON.stringify(echoed)?.slice(0, 60))

  // ── a failure keeps the plugin's own words ───────────────────────────────
  const failedCall = await callTool(term, handle, 'fail', { message: 'the plugin said this' })
  check(failedCall.isError, 'a plugin throw arrives as an error')
  check(failedCall.text.includes('the plugin said this'), 'carrying its sentence, not a summary')
}

// ── unmount, and the tools go with it ──────────────────────────────────────
for (const dispose of disposers.reverse()) dispose()
check(bridged.size === 0, 'unmounting the plugin empties the bridge')

await term(`rm ext ${NAME}`).catch(() => {})
await rm(DIR, { recursive: true, force: true })
client.close()
await started.close()

if (failed) {
  console.log(`${NL}the bridge does not hold`)
  process.exitCode = 1
} else {
  console.log(`${NL}ok — the bridge holds`)
}
