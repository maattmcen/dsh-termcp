// Does termcp pick up a NEW extension directory while it is running?
//
// dsh-termcp's design assumes yes: a scene folder appears at runtime, so the mount must
// follow. The earlier evidence said no (a fresh `zz-bridge` sat at `probing` until the
// daemon restarted) — but that run had other things wrong with it, so this measures the
// question alone: endpoint up and answering, directory written, daemon untouched, polled
// for a minute.
import { listen } from '../bridge-server.mjs'
import { mkdir, writeFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { McpStdio } from '../mcp.mjs'
import { callTool } from './term.mjs'

const NL = String.fromCharCode(10)
const fwd = (p) => p.split(String.fromCharCode(92)).join('/')
const NAME = 'zz-late'
const DIR = join(homedir(), '.termcp', 'extensions', NAME)

const bridged = new Map()
bridged.set('echo', {
  name: 'echo',
  description: 'Echo the value back.',
  parameters: { type: 'object', properties: { value: { type: 'string' } } },
  async execute(a) {
    return { echoed: a.value }
  },
})
const endpoint = await listen({ port: 0, tools: () => bridged })
console.log('endpoint', endpoint.url, '(up and answering before the folder exists)')

const c = new McpStdio({
  command: process.execPath,
  args: ['node_modules/@open-mcp-ai/termcp/bin/termcp.js', 'daemon', 'stdio', '--host', '127.0.0.1', '--port', '18765'],
  onNotification: () => {},
})
await c.start()
const term = async (cmd, extra) => String((await c.call('term', { cmd, ...(extra ?? {}) })).content?.[0]?.text ?? '')

await mkdir(DIR, { recursive: true })
await writeFile(
  join(DIR, 'config.toml'),
  [
    'target = "internal"',
    'enabled = true',
    'resident = true',
    'description = "late arrival"',
    `command = "${fwd(process.execPath)}"`,
    'mode = "pipe"',
    `args = ["${fwd(join(process.cwd(), 'bridge-stdio.mjs'))}", "${endpoint.url}"]`,
    '',
  ].join(NL),
  'utf8',
)

let last
for (let i = 1; i <= 20; i++) {
  await new Promise((r) => setTimeout(r, 3000))
  const line = (await term('ls ext --all')).split(NL).find((l) => l.startsWith(NAME))
  const status = line?.split('\t')[1]
  if (status !== last) {
    console.log(`${String(i * 3).padStart(2)}s  ${line ?? '(absent)'}`)
    last = status
  }
  if (status === 'available') break
}

const finalLine = (await term('ls ext --all')).split(NL).find((l) => l.startsWith(NAME))
const handle = finalLine?.match(/\t(\S+)\t/)?.[1]
console.log()
console.log('after a minute without a restart:', finalLine ?? '(absent)')

if (handle && handle !== '-') {
  const answer = await callTool(term, handle, 'echo', { value: 'late' })
  console.log('and it answers:', answer.split(NL).filter((l) => l.startsWith('{')).join(' '))
} else {
  console.log('no handle — a running daemon does NOT pick up a new extension folder')
}

c.close()
await endpoint.close()
await rm(DIR, { recursive: true, force: true })
