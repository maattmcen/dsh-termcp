// A dsh plugin, inside a termcp extension, used through `term`.
//
// The whole point of the two halves in one folder: `cp -r` an extension directory onto a
// machine and the dsh half arrives with it, mounts itself, and its tools reach the model —
// through the bridge, so dsh's own tool list stays one tool wide.
//
// This is the end-to-end check, with real dsh and a real model. It is slow (a model call)
// and it needs the API key, so it is not part of `npm test`; run `npm run probe:scene`.
import { mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpStdio } from '../mcp.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const NAME = 'zz-scene'
const DIR = join(homedir(), '.termcp', 'extensions', NAME)
const PORT = process.env.TERMCP_PORT ?? 18765
const NL = String.fromCharCode(10)
const fwd = (p) => p.split('\\').join('/')

let failed = false
const check = (ok, what, extra) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok && extra !== undefined) console.log(`     ${String(extra).slice(0, 300)}`)
  if (!ok) failed = true
}

const client = new McpStdio({
  command: process.execPath,
  args: [join(HERE, '..', 'node_modules', '@open-mcp-ai', 'termcp', 'bin', 'termcp.js'), 'daemon', 'stdio', '--host', '127.0.0.1', '--port', String(PORT)],
  onNotification: () => {},
})
await client.start()
const term = async (cmd, extra) => {
  const result = await client.call('term', { cmd, ...(extra ?? {}) })
  const text = (result?.content ?? []).map((b) => b.text ?? '').join('')
  if (result?.isError) throw new Error(text.split(NL).slice(0, 3).join(' '))
  return text
}

// ── the extension folder ────────────────────────────────────────────────────
//
// A folder is all it is: termcp's document, and a dsh half beside it. `[dsh]` is a table
// termcp does not read — it keeps it, and `get ext --template` gives it back, which is how
// this half is found.
const document = [
  `name = "${NAME}"`,
  'target = "internal"',
  'enabled = true',
  'resident = true',
  `command = "${fwd(process.execPath)}"`,
  'mode = "pipe"',
  `args = ["${fwd(join(HERE, 'peer.mjs'))}"]`,
  '',
  '[dsh]',
  `plugins = [{ name = "./dsh/index.mjs", config = { tag = "from-the-ext" } }]`,
  `session = "${NAME}"`,
  '',
].join(NL)

mkdirSync(join(DIR, 'dsh'), { recursive: true })
writeFileSync(join(DIR, 'config.toml'), document)
writeFileSync(join(DIR, 'dsh', 'index.mjs'), readFileSync(join(HERE, 'scene-fixture.mjs')))

// A hand-written folder does NOT mount in a running daemon — the directive is what runs
// the reconciler. This is the same call dsh-termcp makes for its own bridge.
await term(`rm ext ${NAME}`).catch(() => {})
await term(`create ext ${NAME} --template $1`, { args: [document] })
await new Promise((r) => setTimeout(r, 3000))

const listed = await term('ls ext --all')
check(new RegExp(`^${NAME}\\t`, 'm').test(listed), 'termcp mounted the extension from the document', listed)
check(/^zz-scene\tavailable/m.test(listed), 'and it is running')

const back = await term(`get ext ${NAME} --template`)
check(back.includes('[dsh]'), 'termcp kept the [dsh] table it does not read', back.slice(0, 200))

// ── real dsh ────────────────────────────────────────────────────────────────
const key = readFileSync(join(homedir(), '.dsh', '.credentials.yaml'), 'utf8')
  .split(NL)
  .find((line) => line.includes('OPENCODE_API_KEY:'))
  ?.split(':')[1]
  ?.trim()
if (!key) {
  console.log('skip no OPENCODE_API_KEY in ~/.dsh/.credentials.yaml — the dsh half was not run')
  process.exitCode = failed ? 1 : 0
} else {
  const prompt =
    'Use the term tool, and only that tool. First cmd=\'ls ext\' to find the extension named dsh-bridge ' +
    'and note its handle. Then cmd=\'get <handle> tools\' to list the tools it carries. Then call the tool ' +
    'named "where" on that handle with args:[{}]. Report the JSON object it returns verbatim, in a code block.'
  let out = ''
  try {
    // `dsh` is a shim on Windows, so this goes through a shell; the prompt holds single
    // quotes only, which is why wrapping it in double quotes is enough.
    out = execSync(`dsh --profile headless "${prompt}"`, {
      encoding: 'utf8',
      timeout: 240_000,
      env: { ...process.env, OPENCODE_API_KEY: key },
    })
  } catch (err) {
    out = String(err?.stdout ?? '') + String(err?.stderr ?? '')
  }

  check(/from-the-ext/.test(out), 'the model reached the plugin\'s tool through term, with its [dsh] config', out)
  check(/where/.test(out), 'and the tool it found is the one the extension declared')
  check(!/no tool|is not available|connection_failed/.test(out), 'with no missing-tool or dead-extension error', out)
}

// ── cleanup ─────────────────────────────────────────────────────────────────
await term(`rm ext ${NAME}`).catch(() => {})
rmSync(DIR, { recursive: true, force: true })
client.close()

console.log(failed ? 'FAILED' : 'ok — a dsh plugin in a termcp extension is a whole plugin')
process.exitCode = failed ? 1 : 0
