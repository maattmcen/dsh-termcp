// Does a request, its result, and its error cross termcp unchanged?
//
// This is the wire the whole bridge stands on. Everything else in the design — the
// method whitelist, the live-object proxies, the caller identity — is ordinary code that
// can be written and rewritten freely. THIS cannot: if the transport mangles a payload or
// flattens an error, no amount of code above it recovers, and every plugin pays for it.
//
// So the cases below are chosen for what they would break, not for what they exercise:
//
//   a nested value        survives serialisation the whole way out and back
//   an inner quote        survives the DSL's own payload grammar
//   a backslash           survives escaping in both directions
//   non-ASCII             survives a pipe that was written for bytes, not text
//   a thrown error        arrives as the original message, not as "failed"
//   an unknown method     is refused by name, not by silence
//   an unprompted frame   reaches a subscriber (the uplink, a different transport)
//
// Run `npm run probe:rpc` — it installs the extension, restarts the daemon, and runs this.
import { McpStdio } from '../mcp.mjs'

const HOST = process.env.TERMCP_HOST ?? '127.0.0.1'
const PORT = process.env.TERMCP_PORT ?? '18765'
const EXT = 'zz-rpc'
const DSH = 'zz-dsh'

let failed = false
const ok = (what, extra) => console.log(`ok   ${what}${extra ? ` — ${extra}` : ''}`)
const bad = (what, extra) => {
  failed = true
  console.log(`FAIL ${what}${extra ? ` — ${extra}` : ''}`)
}
const check = (condition, what, extra) => (condition ? ok(what, extra) : bad(what, extra))

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const NL = String.fromCharCode(10)

/**
 * Same value, regardless of key order.
 *
 * JSON.stringify is not a comparison: an object that came back with its keys in a
 * different order is the same object, and a test that says otherwise fails on a
 * difference the wire did not make.
 */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

const notes = []
const client = new McpStdio({
  command: process.execPath,
  args: [
    'node_modules/@open-mcp-ai/termcp/bin/termcp.js',
    'daemon',
    'stdio',
    '--host',
    HOST,
    '--port',
    PORT,
  ],
  onNotification: (note) => notes.push(note),
})

await client.start()

/** One `term` line, as the model would send it. */
async function term(cmd) {
  const result = await client.call('term', { cmd })
  return { isError: result?.isError === true, text: String(result?.content?.[0]?.text ?? '') }
}

/** The handle termcp minted for this extension this session. It changes every session. */
async function handleOf(name) {
  const listing = (await term('ls ext --all')).text
  return listing.match(new RegExp(`^${name}\\t\\w+\\t(\\S+)`, 'm'))?.[1]
}

// THE UPLINK NEEDS AN ATTACH, AND THIS IS NOT OPTIONAL.
//
// `termcp/subscribe` puts this session on the delivery list, but a frame can only be
// delivered if something is READING the extension's channel — and termcp creates that
// reader (`extPumpFor`) on one code path only: a request to `/ext/<name>/stream`. A tool
// call through `call <handle> <tool>` does not create it. Measured, twice: zero frames
// before the attach, one after, with the payload intact.
//
// So the bridge's job is: for every extension it cares about, attach once. If the
// extension restarts its channel ends, the pump goes with it, and the attach has to be
// repeated — which is what `notifications/termcp/ext_state` is for.
async function attach(name) {
  const res = await fetch(`http://${HOST}:${PORT}/ext/${name}/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'rpc-wire', version: '0' } },
    }),
  })
  return res.status
}

// The uplink only flows to someone already listening: `termcp/subscribe` replays nothing,
// so the subscription comes before the first call.
await client.request('termcp/subscribe', { ext: '*' })
await sleep(500)

const handle = await handleOf(EXT)
check(handle !== undefined && handle !== '-', 'the extension has a live handle', handle ?? '(none)')
if (handle === undefined) {
  console.log(`\ntermcp does not see ${EXT}. Run: bash probe/rpc-setup.sh && termcp daemon restart?`)
  client.close()
  process.exit(1)
}

/** `call <handle> _dsh <json>` — the downlink, exactly as the model writes it. */
async function dsh(service, method, args) {
  const payload = JSON.stringify(args === undefined ? { service, method } : { service, method, args })
  const answer = await term(`call ${handle} _dsh ${payload}`)
  // A successful call answers with the JSON result on its own line, after the TERM/1
  // header. A failed one answers 4xx/5xx with the message in the body.
  const body = answer.text.split('\n').find((line) => line.startsWith('{'))
  return { ...answer, body, value: body === undefined ? undefined : JSON.parse(body) }
}

// ── a nested value survives the trip ────────────────────────────────────────
{
  const value = { list: [1, 2, { deep: true }], none: null, n: -0.5, empty: '' }
  const answer = await dsh('echo', 'ping', [value])
  check(!answer.isError, 'a call comes back without an error')
  check(
    canonical(answer.value?.echoed?.[0]) === canonical(value),
    'and the value is identical, including nesting and null',
    canonical(answer.value?.echoed?.[0]),
  )
}

// ── the DSL's own payload grammar does not eat the JSON ─────────────────────
{
  const value = 'say "hi" to the \'other\' side'
  const answer = await dsh('echo', 'ping', [value])
  check(answer.value?.echoed?.[0] === value, 'a string with both kinds of quote survives', answer.value?.echoed?.[0])
}

{
  const value = 'a\\b\\c'
  const answer = await dsh('echo', 'ping', [value])
  check(answer.value?.echoed?.[0] === value, 'backslashes arrive as backslashes', JSON.stringify(answer.value?.echoed?.[0]))
}

{
  const value = '管道 · パイプ · 🪈'
  const answer = await dsh('echo', 'ping', [value])
  check(answer.value?.echoed?.[0] === value, 'non-ASCII survives a byte-oriented pipe', answer.value?.echoed?.[0])
}

// ── a failure arrives as itself ─────────────────────────────────────────────
{
  const message = 'boom: the original reason, with detail'
  const answer = await dsh('echo', 'fail', [message])
  check(answer.isError, 'a thrown error is flagged as an error')
  check(answer.text.includes(message), 'and its message arrives verbatim', answer.text.split('\n').find((l) => l.includes('boom')))
}

// ── the whitelist refuses by name ───────────────────────────────────────────
{
  const answer = await dsh('echo', 'missing', [])
  check(answer.isError, 'an unlisted method is an error, not a silent success')
  check(answer.text.includes('not on the method table'), 'and names itself')
  check(answer.text.includes('echo.ping'), 'and lists what is available, so the caller can recover')
}

// ── the uplink needs an attach, and that is the finding ────────────────────
// Not an assumption: the same call is made twice, once before the attach and once
// after, and only the second is expected to arrive.
{
  // MEASURED, NOT ASSERTED. Whether a frame arrives before the attach depends on
  // whether this daemon has ever been attached to — so on a second run of this script
  // it is already true. It is reported because it is the fact that decides the design,
  // and it should not turn into a flaky assertion about someone else's state.
  const before = notes.length
  await dsh('echo', 'emit', ['before the attach'])
  await sleep(1200)
  console.log(
    `note  before the attach: ${notes.length - before} frame(s) — zero on a fresh daemon, ` +
      'which is why the bridge attaches',
  )

  const status = await attach(EXT)
  check(status === 200, 'one POST to /ext/<name>/stream attaches', String(status))
  await sleep(600)
}

// ── the uplink is a different transport, and it works too ───────────────────
{
  const before = notes.length
  const answer = await dsh('echo', 'emit', ['from the test'])
  check(!answer.isError, 'a call that also speaks unprompted still answers')
  await sleep(1500)
  const arrived = notes.slice(before).filter((note) => JSON.stringify(note).includes('notifications/dsh/event'))
  check(arrived.length > 0, 'the frame it spoke reached this subscriber', `${arrived.length} frame(s)`)
  check(
    JSON.stringify(arrived[0] ?? {}).includes('from the test'),
    'and carries the payload it was given',
  )
}

// ── the round trip: this process calls out, and the far side answers ────────
//
// Two independent MCP sessions on one termcp, one call each way. This is the shape the
// whole design rests on: the plugin host is BOTH a server (so dsh reaches its tools) and
// a client (so a plugin reaches dsh's services). If only one direction worked, a plugin
// could be called but could not do anything that needs the harness.
{
  await attach(DSH)
  const dshHandle = await handleOf(DSH)
  check(dshHandle !== undefined, 'the dsh side has its own handle', dshHandle ?? '(none)')

  const before = notes.length
  const answer = await dsh('plugin', 'forward', [dshHandle, 'agents', 'create', ['rpc-session', { cwd: 'D:/work' }]])
  check(!answer.isError, 'a call that forwards to the other side answers', answer.text.split(NL).slice(-1)[0])
  check(
    answer.value?.sessionId === 'rpc-session' && answer.value?.cwd === 'D:/work',
    "and its result is the far side's result, not a wrapper",
    JSON.stringify(answer.value),
  )

  // The far side also speaks. A bridge that only carried request/response would need to
  // poll for this.
  await sleep(1500)
  const heard = notes.slice(before).filter((note) => JSON.stringify(note).includes('session created'))
  check(heard.length > 0, 'and the event the far side emitted arrives here too', `${heard.length} frame(s)`)
}

// ── an error from the far side keeps its own words ──────────────────────────
{
  const dshHandle = await handleOf(DSH)
  const answer = await dsh('plugin', 'forward', [dshHandle, 'agents', 'create', ['rpc-session', {}]])
  check(answer.isError, 'a duplicate session is an error two hops away')
  check(
    answer.text.includes('already exists'),
    "and the far side's sentence is what arrives, not \"the call failed\"",
    answer.text.split(NL).slice(-1)[0],
  )
}

// ── a slow call does not wedge the pipe ─────────────────────────────────────
{
  const started = Date.now()
  const [slow, after] = await Promise.all([dsh('echo', 'slow', [400]), dsh('echo', 'ping', ['behind it'])])
  const elapsed = Date.now() - started
  check(!slow.isError && slow.value?.waited === 400, 'a slow call answers')
  check(after.value?.echoed?.[0] === 'behind it', 'and a later call is not stuck behind it')
  check(elapsed < 2000, 'so both finish well inside one timeout', `${elapsed} ms`)
}

await client.request('termcp/unsubscribe', { ext: '*' }).catch(() => {})
client.close()

if (failed) {
  console.log('\nthe wire does not hold: fix this before building anything above it')
  process.exitCode = 1
} else {
  console.log('\nok — the RPC wire holds')
}
