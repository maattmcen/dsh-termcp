// Scenes read through termcp, against a REAL daemon.
//
// `test-scenes.mjs` proves the reader with canned answers. This proves the answers are the
// ones termcp actually gives — the `ls ext --all` table, the `get ext <name> --template`
// document — because a fake that drifts from the format proves nothing.
//
// It is the path `endpoint` takes when it names another host: this machine's
// `~/.termcp/extensions` has nothing to do with the daemon being talked to, so the folder
// scan is not used at all.
//
//   node probe/remote-scenes.mjs
import { McpStdio } from '../mcp.mjs'
import { readScenesFromTermcp } from '../scenes.mjs'
import { parse as parseToml } from 'smol-toml'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const NL = String.fromCharCode(10)
const HERE = dirname(fileURLToPath(import.meta.url))
const DAEMON_PORT = process.env.TERMCP_PORT ?? 18765
const fwd = (p) => p.split(String.fromCharCode(92)).join('/')

let failed = false
const check = (ok, what, extra) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${extra === undefined ? '' : ` — ${String(extra).slice(0, 220)}`}`)
  if (!ok) failed = true
}

const client = new McpStdio({
  command: process.execPath,
  args: [join(HERE, '..', 'node_modules', '@open-mcp-ai', 'termcp', 'bin', 'termcp.js'), 'daemon', 'stdio', '--host', '127.0.0.1', '--port', String(DAEMON_PORT)],
  onNotification: () => {},
})
await client.start()
const term = async (cmd, extra) => {
  const result = await client.call('term', { cmd, ...(extra ?? {}) })
  const text = (result?.content ?? []).map((b) => b.text ?? '').join('')
  if (result?.isError) throw new Error(text.split(NL).slice(0, 3).join(' '))
  return text
}

// Two extensions, differing only in how they name their dsh half.
const document = (name, spec) =>
  [
    `name = "${name}"`,
    'target = "internal"',
    'enabled = true',
    'resident = true',
    `command = "${fwd(process.execPath)}"`,
    'mode = "pipe"',
    `args = ["${fwd(join(HERE, 'peer.mjs'))}"]`,
    '',
    '[dsh]',
    `plugins = [${JSON.stringify(spec)}]`,
    `session = "${name}-session"`,
    '',
  ].join(NL)

const cases = [
  { name: 'zz-rs-rel', spec: './dsh/index.mjs', expected: false },
  { name: 'zz-rs-pkg', spec: '@scope/half', expected: true },
]
for (const c of cases) {
  await term(`rm ext ${c.name}`).catch(() => {})
  await term(`create ext ${c.name} --template $1`, { args: [document(c.name, c.spec)] })
}
await new Promise((r) => setTimeout(r, 3000))

const warnings = []
const seen = new Map()
const scenes = await readScenesFromTermcp({
  seen,
  call: (cmd) => term(cmd),
  parse: parseToml,
  warn: (w) => warnings.push(w),
})

const byName = new Map(scenes.map((s) => [s.name, s]))
check(byName.has('zz-rs-pkg'), 'the extension became a scene', [...byName.keys()].join(','))
check(byName.get('zz-rs-pkg')?.session === 'zz-rs-pkg-session', "and its session came from the daemon's disk")
check(byName.get('zz-rs-pkg')?.plugins.length === 0, 'but no plugin was resolved: its code is on the other machine')

check(byName.has('zz-rs-rel'), 'the one naming a file is also a scene', [...byName.keys()].join(','))
check(
  warnings.length === 0,
  "and neither declaration warned — a remote plugin list is not this side's to mount",
  warnings.join(' | '),
)

// Every remote scene routes and nothing mounts. That is the whole contract.
check(
  scenes.every((s) => s.plugins.length === 0),
  'every remote scene has an empty plugin list',
  scenes.map((s) => `${s.name}:${s.plugins.length}`).join(' '),
)

// ASKED ONCE PER NAME. A pass runs on every `term` call, so re-reading every document
// would cost one round trip per extension per tool call. The second pass must read none.
const before = seen.size
await readScenesFromTermcp({ call: (cmd) => term(cmd), parse: parseToml, seen })
check(seen.size === before, 'a second pass reads no document again', `${seen.size} vs ${before}`)

// The format itself: if termcp ever wraps the document differently, this is what notices.
const raw = await term('get ext zz-rs-pkg --template')
check(raw.includes('[dsh]'), '`get ext --template` returns the document, [dsh] table and all', raw.slice(0, 160))

for (const c of cases) await term(`rm ext ${c.name}`).catch(() => {})
client.close()
console.log(failed ? 'FAILED' : 'ok — scenes are read through termcp, not off this disk')
process.exitCode = failed ? 1 : 0
