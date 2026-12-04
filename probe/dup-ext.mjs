// What happens when the extension name is already taken?
//
// dsh restarting is the normal case, not the exception: the bridge is registered as a
// termcp extension, the extension is `resident`, and termcp outlives dsh. So on every
// start there is already an entry — pointing at a relay whose endpoint is gone. Whatever
// the answer, it decides whether the bridge does `rm` first.
import { listen } from '../bridge-server.mjs'
import { McpStdio } from '../mcp.mjs'
import { bridgeTemplate } from '../index.mjs'

const NL = String.fromCharCode(10)
const fwd = (p) => p.split(String.fromCharCode(92)).join('/')
const NAME = 'zz-dup'

const bridged = new Map()
bridged.set('echo', {
  name: 'echo',
  description: 'Echo.',
  parameters: { type: 'object', properties: { value: { type: 'string' } } },
  async execute(a) {
    return { echoed: a.value }
  },
})
const endpoint = await listen({ port: 0, tools: () => bridged })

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
const create = () =>
  term(`create ext ${NAME} --template $1`, {
    args: [bridgeTemplate({ name: NAME, transport: 'stdio', url: endpoint.url })],
  })
const statusOf = async () => {
  const line = (await term('ls ext --all')).t.split(NL).find((l) => l.startsWith(`${NAME}\t`))
  return line ?? '(absent)'
}

await term(`rm ext ${NAME}`)
console.log('--- first create')
const first = await create()
console.log(first.t.split(NL).slice(0, 4).join(NL))
await new Promise((r) => setTimeout(r, 2500))
console.log('status:', await statusOf())

console.log()
console.log('--- second create, same name')
const second = await create()
console.log(second.e ? 'ERROR' : 'ok')
console.log(second.t.split(NL).slice(0, 6).join(NL))
await new Promise((r) => setTimeout(r, 2500))
console.log('status:', await statusOf())

await term(`rm ext ${NAME}`)
c.close()
await endpoint.close()
