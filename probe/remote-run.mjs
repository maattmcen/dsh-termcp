// The http transport on a REAL address, which is the only shape that works when termcp is
// on another machine — and the one that stops being local.
//
// Everything else about this run is the same as probe/http-run.mjs; what changes is that
// the endpoint binds a non-loopback interface, so the request termcp makes arrives over
// the network rather than through the loopback shortcut. That is what makes the token
// load-bearing rather than decorative.
//
//   node probe/remote-run.mjs [bind-address]
import { listen } from '../bridge-server.mjs'
import { collectingTools } from '../bridge.mjs'
import { networkInterfaces } from 'node:os'
import { McpStdio } from '../mcp.mjs'
import { callTool } from './term.mjs'
import { bridgeTemplate } from '../index.mjs'

const NL = String.fromCharCode(10)
const NAME = 'zz-remote'
const PORT = 42997
// The daemon's own port, not this probe's endpoint. TERMCP_PORT points a probe at a
// build under test (a second daemon on another port).
const DAEMON_PORT = process.env.TERMCP_PORT ?? 18765
const TOKEN = 'probe-token-' + process.pid

let failed = false
const check = (ok, what, extra) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${extra === undefined ? '' : ` — ${extra}`}`)
  if (!ok) failed = true
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** The first non-loopback IPv4, so this runs without being told an address. */
const pickAddress = () => {
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs ?? []) if (a.family === 'IPv4' && !a.internal) return a.address
  }
  return undefined
}
const bind = process.argv[2] ?? pickAddress()
if (!bind) {
  console.log('no non-loopback address on this machine; nothing to prove')
  process.exit(0)
}
console.log(`     binding ${bind} (not loopback)`)

const bridged = new Map()
const tools = collectingTools(bridged, { log: () => {} })
tools.register({
  name: 'echo',
  description: 'Echo the value back.',
  parameters: { type: 'object', properties: { value: { type: 'string' } } },
  async execute(a) {
    return { echoed: a.value, over: 'network' }
  },
})

const endpoint = await listen({ port: PORT, host: bind, tools: () => bridged, token: TOKEN })
const dial = `http://${bind}:${PORT}/mcp`
console.log(`     endpoint ${dial}`)

// ── the token is the whole difference from loopback ────────────────────────
{
  const anon = await fetch(dial, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  }).catch((err) => ({ status: `unreachable: ${err.message}` }))
  check(anon.status === 401, 'an unauthenticated request over the network is refused', String(anon.status))
}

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

for (const stale of [NAME, `${NAME}-stdio`, `${NAME}-http`]) await term(`rm ext ${stale}`).catch(() => {})

// ONE DOCUMENT, ONE WRITE, AND THE TOKEN IS INSIDE IT. A JSON object written into the
// line is refused (the line is split into words first), and there is no --headers flag any
// more either — the header table is part of the config.toml, which travels as data.
const made = await term(`create ext ${NAME} --template $1`, {
  args: [bridgeTemplate({ name: NAME, transport: 'http', url: dial, token: TOKEN })],
})
if (made.isError) console.log('--- create ext 说了什么 ---' + NL + made.text)
check(!made.isError, 'termcp accepted the remote endpoint', made.isError ? made.text.split(NL)[0] : undefined)

const opened = await term(`open ext ${NAME}`)
check(!opened.isError, 'open ext dials it', opened.isError ? opened.text.split(NL)[0] : undefined)

let handle
for (let i = 0; i < 20 && handle === undefined; i++) {
  await sleep(500)
  const line = (await term('ls ext --all')).text.split(NL).find((l) => l.startsWith(`${NAME}\t`))
  const address = line?.split('\t')[2]?.trim()
  if (address && address !== '-') handle = address
}
check(handle !== undefined, 'termcp reached it over the network', handle ?? '(no handle)')

if (handle !== undefined) {
  const listed = await term(`get ${handle} tools`)
  check(listed.text.includes('echo'), 'and the collected tool is listed')

  const value = 'over the network — "quoted" 🪈'
  const answer = await callTool(term, handle, 'echo', { value })
  const echoed = JSON.parse(answer.text.split(NL).find((l) => l.startsWith('{')) ?? '{}')?.echoed
  check(echoed === value, 'a call crosses the network and the value survives', JSON.stringify(echoed))
  check(answer.text.includes('"over":"network"'), 'answered by the endpoint on the other address')
}

await term(`rm ext ${NAME}`).catch(() => {})
await endpoint.close()
client.close()
console.log(failed ? `${NL}the remote bridge does not hold` : `${NL}ok — the remote bridge holds`)
if (failed) process.exitCode = 1
