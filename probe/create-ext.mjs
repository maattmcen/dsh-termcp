// Can a RUNNING daemon be told to mount a new extension, when watching the folder is not
// enough? The folder route is measured to fail (see probe/late-ext.mjs: one minute at
// `probing`). This is the other route — the directive.
//
// `--args` must come last: it takes the rest of the line, and the parser refuses flags
// that follow it ("flags come before --args").
import { listen } from '../bridge-server.mjs'
import { rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { McpStdio } from '../mcp.mjs'
import { callTool } from './term.mjs'
import { bridgeTemplate } from '../index.mjs'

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
console.log('endpoint', endpoint.url)

const c = new McpStdio({
  command: process.execPath,
  args: ['node_modules/@open-mcp-ai/termcp/bin/termcp.js', 'daemon', 'stdio', '--host', '127.0.0.1', '--port', '18765'],
  onNotification: () => {},
})
await c.start()
const term = async (cmd, extra) => {
  const r = await c.call('term', { cmd, ...(extra ?? {}) })
  return { e: r?.isError === true, t: String(r?.content?.[0]?.text ?? '') }
}
const statusOf = async () => {
  const line = (await term('ls ext --all')).t.split(NL).find((l) => l.startsWith(`${NAME}\t`))
  if (!line) return { line: '(absent)', status: null, handle: null }
  const [, status, handle] = line.split('\t')
  return { line, status, handle: handle === '-' ? null : handle }
}

await rm(DIR, { recursive: true, force: true })
console.log('removed the folder; daemon untouched and running')

const create = await term(`create ext ${NAME} --template $1`, {
  args: [bridgeTemplate({ name: NAME, transport: 'stdio', url: endpoint.url })],
})
console.log('--- create ext')
console.log(create.t.split(NL).slice(0, 6).join(NL))

let last
for (let i = 1; i <= 10; i++) {
  await new Promise((r) => setTimeout(r, 2000))
  const s = await statusOf()
  if (s.status !== last) {
    console.log(`${String(i * 2).padStart(2)}s  ${s.line}`)
    last = s.status
  }
  if (s.status === 'available') break
}

const final = await statusOf()
console.log()
console.log('after create ext, without a restart:', final.line)
if (final.handle) {
  const answer = await callTool(term, final.handle, 'echo', { value: 'late' })
  console.log('and it answers:', answer.t.split(NL).filter((l) => l.startsWith('{')).join(' '))
} else {
  console.log('=> the directive does not mount it either')
}

await term(`rm ext ${NAME}`).catch(() => {})
c.close()
await endpoint.close()
