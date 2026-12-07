// A minimal MCP client over stdio: one child process, newline-delimited JSON-RPC.
//
// This is the whole of dsh-termcp's protocol layer. It is deliberately not a
// general MCP client — no resources, no prompts, no sampling, no client-side
// capability claims. It does the four things this plugin asks of a server:
//
//   initialize          once, then one `notifications/initialized`
//   tools/list          and again whenever the server says the list changed
//   tools/call          one request in, one result out
//   notifications       everything the server sends on its own, handed to one callback
//
// The transport is a pipe, so a frame is a line: the server writes JSON and a
// newline, and a line that does not parse is not a frame — it is whatever the
// server logged to stdout, and dropping it is the only safe reading.

import { spawn } from 'node:child_process'

// termcp's replies can be large (a screen of terminal output); Node's default
// 64 KiB pipe buffer is not the limit here, but a runaway frame still should not
// grow the read buffer without bound.
const MAX_LINE_BYTES = 16 * 1024 * 1024

export class McpStdio {
  #child
  #pending = new Map()
  #seq = 0
  #buf = ''
  #closed = false
  #notify
  #onClose

  /**
   * @param {object} options
   * @param {string} options.command   executable to spawn
   * @param {string[]} options.args    argv, no shell
   * @param {Record<string,string>} [options.env]
   * @param {string} [options.cwd]
   * @param {(note: {method: string, params?: unknown}) => void} [options.onNotification]
   *   called for every server-initiated frame; errors it throws are ignored
   * @param {(reason: string) => void} [options.onClose] called once, including on local close
   */
  constructor({ command, args, env, cwd, onNotification, onClose }) {
    this.#onClose = onClose
    this.#notify = onNotification
    this.#child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], env, cwd })

    this.#child.stdout.setEncoding('utf8')
    this.#child.stdout.on('data', (chunk) => this.#read(chunk))
    this.#child.stdout.on('end', () => this.#die('termcp closed its output'))

    // STDIN CAN DIE UNDER US, AND ITS ERROR EVENT IS FATAL IF NOBODY LISTENS. An endpoint
    // that refuses the connection exits immediately, and the next frame written to the
    // dead pipe raises EPIPE — as an `error` event, which Node turns into a process exit
    // unless it is handled. The exit handler above is what reports the outage; this only
    // keeps a closed pipe from being reported as a crash of the whole harness.
    this.#child.stdin.on('error', (err) => this.#die(`could not write to termcp: ${err.message}`))

    // stderr is diagnostics, not protocol: a server that fails to start says why there.
    this.#child.stderr.setEncoding('utf8')
    this.#child.stderr.on('data', (chunk) => {
      for (const line of chunk.split('\n')) {
        const text = line.trim()
        if (text) this.#log(`stderr: ${text}`)
      }
    })

    this.#child.on('exit', (code, signal) => this.#die(`termcp exited (${signal ?? code})`))
    this.#child.on('error', (err) => this.#die(`termcp could not start: ${err.message}`))
  }

  /** @returns {boolean} */
  get alive() {
    return !this.#closed
  }

  /**
   * Handshake. Resolves with the server's `initialize` result.
   * @returns {Promise<{ protocolVersion: string, serverInfo?: unknown, capabilities?: unknown, instructions?: string }>}
   */
  async start() {
    const result = await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'dsh-termcp', version: '0.0.1' },
    })
    this.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    return result
  }

  /**
   * @param {object} message  a complete JSON-RPC frame
   */
  send(message) {
    if (this.#closed) return
    // A WRITE CAN FAIL AND IT IS NOT AN EXCEPTION. The child may already be gone between
    // the check above and this call — an endpoint that refused the connection exits
    // immediately — and an unhandled `error` event on a socket ends the process. The exit
    // handler is what reports it; this only stops a dead pipe from crashing the harness.
    this.#child.stdin.write(`${JSON.stringify(message)}\n`, (err) => {
      if (err) this.#die(`could not write to termcp: ${err.message}`)
    })
  }

  /**
   * One request, one reply. The promise rejects on a JSON-RPC error, on the
   * connection closing, and on the caller's own signal.
   *
   * @param {string} method
   * @param {unknown} [params]
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<unknown>}
   */
  request(method, params, opts = {}) {
    if (this.#closed) return Promise.reject(new Error('termcp connection is closed'))
    const id = ++this.#seq
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.#pending.delete(id)
        reject(new Error(`cancelled: ${method}`))
      }
      if (opts.signal) {
        if (opts.signal.aborted) return onAbort()
        opts.signal.addEventListener('abort', onAbort, { once: true })
      }
      this.#pending.set(id, {
        resolve: (value) => {
          opts.signal?.removeEventListener('abort', onAbort)
          resolve(value)
        },
        reject: (err) => {
          opts.signal?.removeEventListener('abort', onAbort)
          reject(err)
        },
      })
      this.send({ jsonrpc: '2.0', id, method, params })
    })
  }

  /**
   * @param {AbortSignal} [signal]
   * @returns {Promise<Array<{name: string, description?: string, inputSchema?: unknown}>>}
   */
  async listTools(signal) {
    const result = await this.request('tools/list', {}, { signal })
    return result?.tools ?? []
  }

  /**
   * @param {string} name     the server's own tool name, never a public one
   * @param {unknown} args
   * @param {AbortSignal} [signal]
   * @returns {Promise<unknown>} the MCP result, unflattened
   */
  call(name, args, signal) {
    return this.request('tools/call', { name, arguments: args }, { signal })
  }

  /** Close the child and reject everything still waiting. Idempotent. */
  close() {
    this.#die('closed by caller')
    try {
      this.#child.stdin.end()
    } catch {}
    try {
      this.#child.kill()
    } catch {}
  }

  #read(chunk) {
    this.#buf += chunk
    if (this.#buf.length > MAX_LINE_BYTES) {
      this.#die('a frame exceeded the read buffer')
      return
    }
    let nl
    while ((nl = this.#buf.indexOf('\n')) >= 0) {
      const line = this.#buf.slice(0, nl).trim()
      this.#buf = this.#buf.slice(nl + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        // Not a frame: something the server printed. Dropping it is the only
        // reading that cannot corrupt the protocol.
        continue
      }
      this.#dispatch(msg)
    }
  }

  #dispatch(msg) {
    if (msg.id !== undefined && this.#pending.has(msg.id)) {
      const waiter = this.#pending.get(msg.id)
      this.#pending.delete(msg.id)
      if (msg.error) {
        const err = new Error(msg.error.message ?? `json-rpc error ${msg.error.code}`)
        err.code = msg.error.code
        err.data = msg.error.data
        waiter.reject(err)
      } else {
        waiter.resolve(msg.result)
      }
      return
    }
    if (typeof msg.method === 'string') {
      try {
        this.#notify?.(msg)
      } catch (err) {
        this.#log(`notification handler threw: ${err?.message ?? err}`)
      }
    }
  }

  #die(reason) {
    if (this.#closed) return
    this.#closed = true
    const waiters = [...this.#pending.values()]
    this.#pending.clear()
    for (const waiter of waiters) waiter.reject(new Error(reason))
    this.#onClose?.(reason)
  }

  #log(text) {
    // The host plugin owns logging; until it is attached, stderr is the honest place.
    process.stderr.write(`dsh-termcp: ${text}\n`)
  }
}
