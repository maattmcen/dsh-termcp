// One runnable check for mcp.mjs: the client talks to a real termcp over a real
// pipe, does the handshake, lists tools, calls one, and subscribes.
//
// It spawns `termcp daemon stdio`, which brings an instance up if the address is
// empty — so this passes on a machine where nothing else is running.
import { createRequire } from 'node:module'
import { McpStdio } from './mcp.mjs'

const require = createRequire(import.meta.url)
const WRAPPER = require.resolve('@open-mcp-ai/termcp/bin/termcp.js')

const client = new McpStdio({
  command: process.execPath,
  args: [WRAPPER, 'daemon', 'stdio', '--host', '127.0.0.1', '--port', '18765'],
})

try {
  const init = await client.start()
  if (init.serverInfo?.name !== 'termcp') throw new Error(`unexpected server: ${JSON.stringify(init.serverInfo)}`)
  if (typeof init.protocolVersion !== 'string') throw new Error('no protocolVersion')

  const tools = await client.listTools()
  const names = tools.map((t) => t.name)
  if (names.join() !== 'term') throw new Error(`expected exactly one tool "term", got ${names}`)
  if (!tools[0].inputSchema) throw new Error('term tool has no inputSchema')

  const help = await client.call('term', { cmd: 'help' })
  const text = (help?.content ?? []).map((b) => b.text ?? '').join('')
  if (!text.includes('open')) throw new Error(`help did not return the directive list: ${text.slice(0, 200)}`)

  const sub = await client.request('termcp/subscribe', { ext: '*' })
  if (sub?.subscribed?.join() !== '*') throw new Error(`subscribe answered ${JSON.stringify(sub)}`)

  // A failing command is an MCP *result* with isError, not a JSON-RPC error:
  // the call succeeded and the tool said no. Both shapes must reach the caller
  // distinguishable, because a tool layer has to turn one of them into a throw.
  const bad = await client.call('term', { cmd: 'open ext __does_not_exist__' })
  if (bad?.isError !== true) throw new Error('a failing command did not set isError')
  const badText = (bad.content ?? []).map((b) => b.text ?? '').join('')
  if (!badText.includes('not found')) throw new Error(`failure text lost the reason: ${badText.slice(0, 200)}`)

  console.log(`ok — ${init.serverInfo.name} ${init.serverInfo.version}, ${names.length} tool, subscribe=${sub.subscribed}`)
} finally {
  client.close()
}
