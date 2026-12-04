// The far end of the RPC wire: an MCP server that answers `_dsh {service, method, args}`.
//
// IT IMPLEMENTS NOTHING. Every method below is a stand-in for a dsh service that will
// eventually live on the other side of a process boundary. The point of this process is
// to answer one question and then get out of the way:
//
//   can a JSON request, its result, and its original error cross termcp and come back
//   unchanged?
//
// So the four methods are chosen for what they prove, not for what they do:
//
//   echo.ping     a JSON value survives the trip out and back
//   echo.fail     a thrown error arrives as the same message, not as "failed"
//   echo.emit     the far end can speak unprompted (the uplink)
//   echo.slow     a call that outlives its caller does not wedge the pipe
//
// Line-delimited JSON-RPC on stdout. Anything that is not a frame goes to stderr, because
// stdout is the protocol.
import { createInterface } from 'node:readline'
import { McpStdio } from '../mcp.mjs'

const NAME = process.env.RPC_NAME ?? 'zz-rpc'
const TERMCP = { host: process.argv[2] ?? '127.0.0.1', port: process.argv[3] ?? '18765' }
let seq = 0

const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`)
const note = (method, params) => send({ jsonrpc: '2.0', method, params })
const log = (line) => process.stderr.write(`[${NAME}] ${line}\n`)

/** Speak one event of our own — this is the uplink half, and it needs nobody's request. */
function emit(why, detail) {
  seq += 1
  note('notifications/dsh/event', { seq, why, detail: detail ?? null, pid: process.pid })
  log(`spoke: notifications/dsh/event #${seq} (${why})`)
}

/**
 * The mirror of `_dsh`: a tool ON THE HOST that a remote caller uses to reach INTO dsh.
 *
 * Both sides expose one dispatcher rather than one tool per service method. That is the
 * whole point of the shape — the tool list never grows as services are added, and the
 * vocabulary is data (`{service, method, args}`) rather than schema.
 */
const CALLBACK = {
  name: '_dsh_ask',
  description: 'The dsh side asks this process to do something. Answers with the JSON result.',
  inputSchema: {
    type: 'object',
    properties: {
      service: { type: 'string' },
      method: { type: 'string' },
      args: { type: 'array' },
    },
    required: ['service', 'method'],
  },
}

/**
 * The host's own client back to termcp.
 *
 * A PLUGIN HOST IS BOTH ENDS OF THE WIRE. It serves tools (so dsh can call in) and it
 * calls out (so a plugin can reach a dsh service). Those are two different MCP roles on
 * one process, and creating the client lazily keeps a host that never calls out from
 * paying for a second stdio bridge.
 */
let outbound
async function termClient() {
  if (outbound) return outbound
  const { createRequire } = await import('node:module')
  const wrapper = createRequire(import.meta.url).resolve('@open-mcp-ai/termcp/bin/termcp.js')
  const client = new McpStdio({
    command: process.execPath,
    args: [wrapper, 'daemon', 'stdio', '--host', TERMCP.host, '--port', TERMCP.port],
    onNotification: () => {},
  })
  await client.start()
  log(`outbound ready on ${TERMCP.host}:${TERMCP.port}`)
  outbound = client
  return client
}

/** One `term` line on the host's own connection. */
async function term(cmd) {
  const client = await termClient()
  const result = await client.call('term', { cmd })
  return { isError: result?.isError === true, text: String(result?.content?.[0]?.text ?? '') }
}

/**
 * RPC, one hop further out: this process asking the dsh side for a service.
 *
 * The failure path is the point. An error on the far side comes back as `isError` plus
 * the original message, and this rethrows THAT — so a plugin five frames deep reads the
 * same sentence the service threw, not "the call failed".
 */
async function callDshSide(target, service, method, args) {
  const payload = JSON.stringify({ service, method, args })
  const answer = await term(`call ${target} _dsh ${payload}`)
  const NL = String.fromCharCode(10)
  const body = answer.text.split(NL).find((l) => l.startsWith('{'))
  if (answer.isError || body === undefined) {
    throw new Error(`remote ${service}.${method}: ${answer.text.split(NL).slice(-1)[0]}`)
  }
  return JSON.parse(body)
}

/**
 * What this process offers to dsh. Deliberately empty of dsh knowledge: these stand in
 * for a plugin's own tools, and they exist so a test can prove dsh can reach them.
 */
const SERVED = {
  'plugin.echo': async (args) => ({ echoed: args, pid: process.pid }),

  // THE ROUND TRIP. A caller reaches this process, and this process reaches the dsh side
  // through its own independent connection — two MCP sessions, one termcp, and the value
  // has to survive both.
  'plugin.forward': async ([target, service, method, args]) =>
    callDshSide(String(target), String(service), String(method), args),

  'plugin.fail': async (args) => {
    throw new Error(String(args[0] ?? 'deliberate failure'))
  },
}

const TOOL = {
  name: '_dsh',
  description:
    'Call one dsh service method on the other side of the process boundary. ' +
    'Success returns the JSON result; failure returns isError with the original message.',
  inputSchema: {
    type: 'object',
    properties: {
      service: { type: 'string', description: 'The dsh service, e.g. "agents".' },
      method: { type: 'string', description: 'The method on that service.' },
      args: { type: 'array', description: 'Positional arguments.' },
    },
    required: ['service', 'method'],
  },
}

/**
 * The method table. A WHITELIST, not reflection: every entry is a promise about what a
 * remote caller may reach, and a promise nobody can keep by accident.
 */
const METHODS = {
  'echo.ping': async (args) => ({ echoed: args, pid: process.pid }),
  'echo.fail': async (args) => {
    throw new Error(String(args[0] ?? 'deliberate failure'))
  },
  'echo.emit': async (args) => {
    emit('asked to', args[0] ?? null)
    return { spoke: true }
  },
  'echo.slow': async (args) => {
    await new Promise((resolve) => setTimeout(resolve, Number(args[0] ?? 50)))
    return { waited: Number(args[0] ?? 50) }
  },
  // The whitelist's own boundary, so a test can prove an unlisted method is refused
  // with a message rather than by silence.
  'echo.missing': undefined,
}

const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const replyError = (id, message) =>
  send({ jsonrpc: '2.0', id, error: { code: -32000, message } })

async function callDsh(args) {
  const service = String(args?.service ?? '')
  const method = String(args?.method ?? '')
  const key = `${service}.${method}`
  const fn = METHODS[key]
  if (typeof fn !== 'function') {
    throw new Error(`_dsh: ${key} is not on the method table (known: ${Object.keys(METHODS).filter((k) => METHODS[k]).join(', ')})`)
  }
  const result = await fn(Array.isArray(args?.args) ? args.args : [])
  // THE RESULT IS TEXT-CARRIED JSON. MCP's tool result is content blocks, so the value
  // and its error have one place each: text for the value, isError for the failure.
  return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false }
}

/** One `{service, method, args}` from dsh, dispatched against this process's own table. */
async function answerDsh(args) {
  const key = `${String(args?.service ?? '')}.${String(args?.method ?? '')}`
  const fn = SERVED[key]
  if (typeof fn !== 'function') {
    throw new Error(`_dsh_ask: ${key} is not on the served table (known: ${Object.keys(SERVED).join(', ')})`)
  }
  const result = await fn(Array.isArray(args?.args) ? args.args : [])
  return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false }
}

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  let frame
  try {
    frame = JSON.parse(line)
  } catch {
    log(`not JSON: ${line.slice(0, 120)}`)
    return
  }
  void (async () => {
    const { id, method, params } = frame
    try {
      if (method === 'initialize') {
        reply(id, {
          protocolVersion: params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: NAME, version: '0' },
          instructions:
            'This process answers _dsh {service, method, args}. It exists to prove that a ' +
            'request, its result, and its error cross the termcp wire unchanged.',
        })
      } else if (method === 'notifications/initialized') {
        emit('channel came up')
      } else if (method === 'tools/list') {
        reply(id, { tools: [TOOL, CALLBACK] })
      } else if (method === 'tools/call') {
        if (params?.name === TOOL.name) {
          reply(id, await callDsh(params.arguments))
          return
        }
        if (params?.name === CALLBACK.name) {
          reply(id, await answerDsh(params.arguments))
          return
        }
        replyError(id, `no tool ${String(params?.name)}`)
      } else if (method === 'ping') {
        reply(id, {})
      } else if (id !== undefined) {
        replyError(id, `no method ${String(method)}`)
      }
    } catch (err) {
      // THE ERROR PATH THAT MATTERS. A tool that fails is a *result* with isError, not a
      // JSON-RPC error: the difference is whether the caller can read why.
      if (method === 'tools/call') {
        const message = String(err?.message ?? err)
        log(`failed: ${message}`)
        reply(id, { content: [{ type: 'text', text: message }], isError: true })
      } else if (id !== undefined) {
        replyError(id, String(err?.message ?? err))
      }
    }
  })()
})
