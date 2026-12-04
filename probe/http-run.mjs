// The http transport, end to end: an endpoint on a fixed port, mounted in termcp by
// `--url`, and a tool called through it.
//
// This is the shape for a deployment where termcp is on another machine — no child
// process, nothing spawned, just a dial. It is also the shape that needs a token in front
// of it, because an inbound request reaches every collected plugin tool.
import { listen } from '../bridge-server.mjs'
import { collectingTools } from '../bridge.mjs'
import { McpStdio } from '../mcp.mjs'
import { callTool } from './term.mjs'
import { bridgeTemplate } from '../index.mjs'

const NL = String.fromCharCode(10)
const NAME = 'zz-http'
const PORT = 42991
// The daemon's own port, not this probe's endpoint. TERMCP_PORT points a probe at a
// build under test (a second daemon on another port).
const DAEMON_PORT = process.env.TERMCP_PORT ?? 18765

let failed = false
const check = (ok, what, extra) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${extra === undefined ? '' : ` — ${extra}`}`)
  if (!ok) failed = true
}

const bridged = new Map()
const tools = collectingTools(bridged, { log: () => {} })
tools.register({
  name: 'echo',
  description: 'Echo the value back.',
  parameters: { type: 'object', properties: { value: { type: 'string' } } },
  async execute(a) {
    return { echoed: a.value, via: 'http' }
  },
})

const endpoint = await listen({ port: PORT, tools: () => bridged })
console.log(`     endpoint ${endpoint.url} (fixed port, nothing spawned)`)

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
// ONE DOCUMENT, ONE WRITE: the extension grammar has no field flags any more, and the
// TOML travels as data rather than pasted into the line.
const made = await term(`create ext ${NAME} --template $1`, {
  args: [bridgeTemplate({ name: NAME, transport: 'http', url: endpoint.url })],
})
check(!made.isError, 'termcp accepted the endpoint as an extension', made.isError ? made.text.split(NL)[0] : undefined)

// AN HTTP EXTENSION IS DIALED, NOT SPAWNED, so `create ext` alone leaves a session with
// no connection on it — the MCP address does not exist until `open ext` makes one. That
// is the difference from the stdio form, where the channel comes up with the process.
const opened = await term(`open ext ${NAME}`)
check(!opened.isError, 'open ext dials it', opened.isError ? opened.text.split(NL)[0] : undefined)

// THE ADDRESS CAN CONTAIN A SPACE (`<session> mcp:1`), so it is everything between the
// second and the last field — not `\S+`, which silently truncates it to the session.
let handle
for (let attempt = 0; attempt < 20 && handle === undefined; attempt++) {
  await new Promise((r) => setTimeout(r, 400))
  const line = (await term('ls ext --all')).text.split(NL).find((l) => l.startsWith(`${NAME}\t`))
  const address = line?.split('\t')[2]?.trim()
  if (address && address !== '-') handle = address
}
check(handle !== undefined, 'termcp dialled it and it is live', handle ?? '(no handle)')

if (handle !== undefined) {
  const listed = await term(`get ${handle} tools`)
  check(listed.text.includes('echo'), 'the collected tool is listed')

  const value = 'over http — "quoted" 🪈'
  const answer = await callTool(term, handle, 'echo', { value })
  // The answer is a frame, not the 200 body: `call` acknowledges the request and the
  // result arrives on the channel.
  const body = answer.text.split(NL).find((l) => l.startsWith('{'))
  let echoed
  try {
    echoed = JSON.parse(body)?.echoed
  } catch {}
  check(echoed === value, 'a call reaches the plugin over http, value intact', JSON.stringify(echoed))
}

// ── and it goes away when the endpoint does ────────────────────────────────
await term(`rm ext ${NAME}`)
await endpoint.close()
const gone = (await term('ls ext --all')).text.includes(NAME)
check(!gone, 'removing the extension leaves termcp clean')

client.close()
console.log(failed ? `${NL}http does not hold` : `${NL}ok — http holds`)
if (failed) process.exitCode = 1
