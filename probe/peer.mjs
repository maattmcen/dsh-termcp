// A minimal MCP server over stdio, for walking the uplink end to end.
//
// It exists to answer one question: does a frame this process speaks on its own reach a
// subscriber on termcp's main endpoint? So it does the three things a peer must do
// (handshake, tool table, tool call) and then does the thing that is the point — speaks
// unprompted, twice: once when its channel comes up, and once after every tool call.
//
// Line-delimited JSON-RPC on stdout. Anything that is not a frame goes to stderr, because
// stdout is the protocol.
import { createInterface } from 'node:readline'

const NAME = process.env.PROBE_NAME ?? 'zz-probe'
let seq = 0
let booted = false

const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`)
const note = (method, params) => send({ jsonrpc: '2.0', method, params })
const log = (line) => process.stderr.write(`[${NAME}] ${line}\n`)

/** The event the whole exercise is about: a frame nobody asked for. */
function job(why) {
  seq += 1
  note('notifications/acme/job', {
    seq,
    why,
    pid: process.pid,
    at: new Date().toISOString(),
  })
  log(`spoke: notifications/acme/job #${seq} (${why})`)
}

const TOOLS = [
  {
    name: 'ping',
    description: 'Answer with pong, then speak one job event of its own.',
    inputSchema: {
      type: 'object',
      properties: { note: { type: 'string', description: 'echoed back in the event' } },
    },
  },
]

const HANDLERS = {
  ping(args) {
    // THE ORDER MATTERS: answer first, speak second. A peer that speaks before answering
    // still works, but answering first keeps "the call succeeded" and "the event arrived"
    // two separately observable facts.
    queueMicrotask(() => job(args?.note ?? 'a tool call'))
    return { content: [{ type: 'text', text: `pong from ${NAME} (pid ${process.pid})` }] }
  },
}

function handle(frame) {
  const { id, method, params } = frame

  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: NAME, version: '0.0.0' },
      },
    })
  }
  if (method === 'notifications/initialized') {
    if (booted) return
    booted = true
    log('handshake done')
    // THE LIFECYCLE EVENT: the channel came up. termcp's reconciler started this process,
    // so "we booted" is the moment the extension's lifecycle produced a frame.
    return job('channel came up')
  }
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
  if (method === 'tools/call') {
    const run = HANDLERS[params?.name]
    if (!run) {
      return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `no tool ${params?.name}` } })
    }
    return send({ jsonrpc: '2.0', id, result: run(params.arguments) })
  }
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} })
  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `no method ${method}` } })
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const text = line.trim()
  if (!text) return
  try {
    handle(JSON.parse(text))
  } catch {
    log(`not a frame: ${text.slice(0, 80)}`)
  }
})

log(`started, waiting for initialize`)
