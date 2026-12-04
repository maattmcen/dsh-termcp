// The bridge's far end: the collected tools, spoken as MCP.
//
// ONE SERVER, TWO TRANSPORTS. The endpoint below is an HTTP streamable-MCP handler, and
// `bridge-stdio.mjs` relays a stdio client into the very same handler — so the semantics
// live here, once. Which one an operator uses is a deployment question, not a design one:
//
//   http    termcp mounts the extension by `url`. No second process, and it works from
//           another machine. Needs dsh to be serving HTTP (the web profile is).
//   stdio   termcp mounts the extension by `command`, running the relay. Needs no
//           listening port and no web server, so it also works in a headless boot.
//
// SESSIONS ARE MINTED AND NOT ENFORCED. MCP asks the server to hand out a session id on
// initialize and to accept it afterwards; nothing here keeps per-session state, so the id
// is a courtesy rather than a capability — and enforcing it would only break a client
// whose relay outlived an endpoint restart (which is exactly what a dsh restart is).
// Statefulness would buy nothing: the tools live in the dsh process either way.
import { randomUUID } from 'node:crypto'

const SESSION_HEADER = 'mcp-session-id'

/**
 * @param {object} deps
 * @param {() => Map<string, any>} deps.tools   the collected map, read at call time
 * @param {(text: string) => void} [deps.log]
 * @param {string} [deps.name]
 * @param {string} [deps.token]   when set, every request must carry it as a bearer
 */
export function createMcpServer({ tools, log = () => {}, name = 'dsh-termcp', token }) {
  /** Sessions that have initialized. Kept only so DELETE has something to delete. */
  const sessions = new Set()

  const reply = (res, id, result, extraHeaders = {}) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id, result })
    res.writeHead(200, { 'content-type': 'application/json', ...extraHeaders })
    res.end(body)
  }
  const replyError = (res, id, message) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message } }))
  }

  const toolList = () =>
    [...tools().values()].map((definition) => ({
      name: definition.name,
      description: definition.description ?? '',
      inputSchema: definition.parameters ?? { type: 'object', properties: {} },
    }))

  /**
   * One tool call. THE ERROR PATH IS THE POINT: a plugin's `throw` becomes an MCP result
   * with `isError`, carrying the plugin's own sentence. Anything that flattened it into
   * "the call failed" would leave the model unable to correct itself, which is the whole
   * reason the tool is reachable at all.
   */
  async function callTool(params, signal) {
    const definition = tools().get(String(params?.name ?? ''))
    if (!definition) {
      throw new Error(`no tool named "${String(params?.name)}"; this bridge offers ${[...tools().keys()].join(', ') || '(nothing)'}`)
    }
    try {
      // A TOOL THAT SAID `when` IS GATED HERE, because a call is its only step. dsh asks
      // the condition before putting the tool in front of the model; the bridge asks it
      // before running it, and a refusal reads as a normal error the model can act on.
      if (definition.when !== undefined) {
        const admitted = await definition.when({ signal })
        if (!admitted) return { content: [{ type: 'text', text: `tool "${definition.name}" is not available right now` }], isError: true }
      }
      const args = params?.arguments ?? {}
      const value = await definition.execute(args, { signal, callId: randomUUID() })
      // A TOOL THAT DECLARED NO RENDERER STILL HAS TO SAY SOMETHING READABLE. dsh's
      // registry requires `output.render`, so a definition reaching here without one came
      // from a plugin written for the bridge — and `String({…})` would hand the model
      // `[object Object]`, which is a silent loss of the whole result rather than a
      // formatting preference.
      const blocks = definition.output?.render?.(args, value) ?? [
        { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value ?? null) },
      ]
      return { content: blocks, isError: false }
    } catch (err) {
      const message = String(err?.message ?? err)
      log(`tool ${definition.name} failed: ${message}`)
      return { content: [{ type: 'text', text: message }], isError: true }
    }
  }

  /** One JSON-RPC frame in, one reply out. `undefined` means "notification, nothing to say". */
  async function handleFrame(frame, { signal } = {}) {
    const { id, method, params } = frame ?? {}
    if (method === 'initialize') {
      const session = randomUUID()
      sessions.add(session)
      return {
        result: {
          protocolVersion: params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name, version: '0' },
          // The instructions a client shows its model. Deliberately about discovery
          // rather than a catalogue: the list changes whenever a plugin is mounted.
          instructions:
            'Tools exposed from plugins loaded by the dsh-termcp bridge. Call tools/list ' +
            'for the current set; each tool is the plugin\'s own, with its own errors.',
        },
        headers: { [SESSION_HEADER]: session },
      }
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return undefined
    if (method === 'tools/list') return { result: { tools: toolList() } }
    if (method === 'tools/call') return { result: await callTool(params, signal) }
    if (method === 'ping') return { result: {} }
    if (id === undefined) return undefined
    throw new Error(`no method ${String(method)}`)
  }

  /**
   * An HTTP request. Only the streamable transport: POST for requests, GET for the
   * server→client stream a client is entitled to open, DELETE to end a session.
   */
  async function handleRequest(req, res, { body } = {}) {
    const method = String(req.method ?? 'GET').toUpperCase()

    // A TOKEN IS CHECKED BEFORE ANYTHING ELSE, because an inbound request here can reach
    // every collected plugin tool — the plugins' own permissions are not in the way.
    // Loopback-only binding is the default; this is for the deployment that has to listen
    // on a real address, where "nobody else can reach it" stops being true.
    if (token !== undefined) {
      const given = String(req.headers?.authorization ?? '')
      if (given !== `Bearer ${token}`) {
        res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } }))
        return
      }
    }

    if (method === 'GET') {
      // A client that opens this is listening for server-initiated messages. This bridge
      // has none to send — a plugin's events reach dsh, not MCP clients — so the stream
      // is opened, held, and kept alive. Returning 405 instead would break clients that
      // treat the stream as their presence on the session.
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      })
      res.write(': listening\n\n')
      const keep = setInterval(() => res.write(': keep-alive\n\n'), 15_000)
      keep.unref?.()
      const done = () => {
        clearInterval(keep)
        res.end()
      }
      req.on?.('close', done)
      req.on?.('aborted', done)
      res.on?.('close', () => clearInterval(keep))
      return
    }

    if (method === 'DELETE') {
      const session = req.headers?.[SESSION_HEADER]
      if (session) sessions.delete(String(session))
      res.writeHead(204)
      res.end()
      return
    }

    if (method !== 'POST') {
      res.writeHead(405, { allow: 'GET, POST, DELETE' })
      res.end()
      return
    }

    let frame
    try {
      frame = JSON.parse(typeof body === 'string' ? body : String(body ?? '{}'))
    } catch (err) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `not JSON: ${err.message}` } }))
      return
    }

    const session = req.headers?.[SESSION_HEADER]
    if (session) sessions.add(String(session))

    try {
      const outcome = await handleFrame(frame, { signal: undefined })
      if (outcome === undefined) {
        // A notification: accepted, nothing to say. 202 is what the spec asks for.
        res.writeHead(202)
        res.end()
        return
      }
      reply(res, frame.id, outcome.result, outcome.headers)
    } catch (err) {
      replyError(res, frame.id, String(err?.message ?? err))
    }
  }

  return { handleRequest, handleFrame, toolList, sessions }
}

/**
 * A standalone listener, for a deployment with no dsh web server, and for the tests.
 *
 * Body reading is explicit rather than left to a framework: dsh's `webServer` hands over a
 * bare `req`/`res`, so the handler cannot assume anything has parsed the request.
 */
export async function listen({ port = 0, host = '127.0.0.1', ...deps }) {
  const { createServer } = await import('node:http')
  const server = createMcpServer(deps)
  const http = createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      void server.handleRequest(req, res, { body: Buffer.concat(chunks).toString('utf8') })
    })
  })
  await new Promise((resolve, reject) => {
    http.once('error', reject)
    http.listen(port, host, resolve)
  })
  const address = http.address()
  const url = `http://${host}:${typeof address === 'object' && address ? address.port : port}/mcp`
  return {
    url,
    server,
    // CLOSING HAS TO HANG UP ON WHOEVER IS LISTENING. `http.close()` only stops accepting
    // and then waits for open connections to end — and this server deliberately holds one
    // open per client: the GET stream a client is entitled to. So a plain close waits for
    // the client that is waiting for the server, which is forever. In dsh that is an unload
    // that never finishes.
    close: () =>
      new Promise((resolve) => {
        http.closeAllConnections?.()
        http.close(resolve)
      }),
  }
}
