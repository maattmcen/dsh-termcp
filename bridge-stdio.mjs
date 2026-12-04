#!/usr/bin/env node
// The stdio half of the bridge: a termcp extension that is a `command` rather than a
// `url`.
//
// WHY IT EXISTS WHEN THERE IS ALREADY AN HTTP ENDPOINT. Two deployments cannot use that
// endpoint. A headless dsh has no `webServer`, so there is nowhere to mount a route; and
// a deployment that must not open a listening socket at all cannot host one either. The
// relay is the same MCP traffic over a pipe that termcp already owns.
//
// IT INTERPRETS NOTHING. Every stdin line is POSTed verbatim and every body is written
// back verbatim, which is the contract termcp's own bridge keeps for the same job. The
// semantics — sessions, tools, errors — live in bridge-server.mjs, once.
//
// Usage: node bridge-stdio.mjs <endpoint-url> [token]
//   stdout carries MCP messages only; diagnostics go to stderr.
import { createInterface } from 'node:readline'

const SESSION_HEADER = 'mcp-session-id'

const endpoint = process.argv[2]
const token = process.argv[3]
if (!endpoint) {
  process.stderr.write('bridge-stdio: usage: bridge-stdio.mjs <endpoint-url> [token]\n')
  process.exit(2)
}

let session
const log = (line) => process.stderr.write(`[dsh-bridge] ${line}\n`)

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const text = line.trim()
  if (!text) return
  void (async () => {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }
    if (session) headers[SESSION_HEADER] = session
    if (token) headers.authorization = `Bearer ${token}`

    let response
    try {
      response = await fetch(endpoint, { method: 'POST', headers, body: text })
    } catch (err) {
      // THE ONLY PLACE A TRANSPORT FAILURE CAN BE REPORTED AS A PROTOCOL ANSWER. A caller
      // that gets silence hangs; a caller that gets a JSON-RPC error can retry or report.
      let id
      try {
        id = JSON.parse(text).id
      } catch {}
      if (id !== undefined) {
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: `bridge unreachable: ${err.message}` } })}\n`,
        )
      }
      log(`post failed: ${err.message}`)
      return
    }

    const minted = response.headers.get(SESSION_HEADER)
    if (minted) session = minted

    if (response.status === 202) {
      // A notification was accepted. Nothing to say, and saying nothing is correct.
      log('accepted a notification')
      return
    }

    const body = await response.text()
    if (!body) {
      log(`empty reply (${response.status})`)
      return
    }
    // Verbatim, one line: stdout is the protocol and a client parses it line by line.
    process.stdout.write(`${body.replace(/\n/g, ' ')}\n`)
  })()
})

rl.on('close', () => {
  // termcp closed the pipe: it is done with this extension.
  process.exit(0)
})
