// Exercise the real wrapper and stdio transport without touching a user's daemon.
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, appendFile, unlink, rmdir } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { apply } from './index.mjs'

if (process.argv[2] === 'peer') {
  const log = join(process.env.TERMCP_DATA_DIR, 'calls')
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line)
    if (id == null) continue
    const cmd = params?.arguments?.cmd
    await appendFile(log, `${cmd ?? method}\n`)
    if (cmd === 'drop') process.exit(0) // request executed, reply lost
    const result = method === 'initialize' ? { serverInfo: { name: 'fixture' } }
      : method === 'termcp/subscribe' ? { subscribed: ['*'] }
      : { content: [{ type: 'text', text: 'ok' }] }
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
  }
} else {
  const dir = await mkdtemp(join(tmpdir(), 'term-reconnect-'))
  const bin = join(dir, '.bin')
  const calls = join(dir, 'calls')
  process.env.TERMCP_DATA_DIR = dir
  delete process.env.TERMCP_BIN
  const peer = `"${process.execPath}" "${fileURLToPath(import.meta.url)}" peer`
  // Fail the initial launch. The fixture replaces it only after failure is observed.
  await writeFile(bin, `"${join(dir, 'missing')}"`)
  const effects = [], tools = new Set()
  let route, restarts = 0
  const unload = async () => {
    for (const d of effects.splice(0).reverse()) await d()
  }
  const ctx = {
    effect(f) { const d = f(); if (typeof d === 'function') effects.push(d) },
    fiber: { async restart() { restarts++; await unload(); await load() } },
    inject(names, f) {
      if (names.includes('webServer')) f(ctx)
      return { dispose() {} }
    },
    webServer: { register(r) { route = r; return () => { route = null } } },
    tools: { register(t) { assert.equal(tools.size, 0); tools.add(t); return () => tools.delete(t) } },
  }
  const load = () => apply(ctx, { mount: false, bridge: { mode: 'off' } })
  const status = async () => {
    let connection
    await route?.handler({}, { writeHead() {}, end(s) { connection = JSON.parse(s).connection } })
    return connection
  }
  const waitFor = async (fn) => {
    const until = Date.now() + 15_000
    while (!await fn()) {
      if (Date.now() > until) throw Error('timed out waiting for fixture state')
      await sleep(20)
    }
  }
  const call = (cmd) => [...tools][0].execute({ cmd }, {})
  try {
    await load()
    assert.equal((await status()).connected, false)
    await writeFile(bin, peer)
    await waitFor(async () => (await status())?.subscribed)
    await assert.rejects(call('drop'))
    assert.equal((await status()).connected, false)
    assert.equal((await status()).subscribed, false)
    await waitFor(async () => (await status())?.subscribed)
    assert.equal(await call('check'), 'ok')
    assert.equal(restarts, 2)
    assert.deepEqual((await readFile(calls, 'utf8')).trim().split('\n'),
      ['initialize', 'termcp/subscribe', 'drop', 'initialize', 'termcp/subscribe', 'check'])
    await assert.rejects(call('drop'))
    await unload()
    // Short-lived attempts back off; unloading must cancel the pending retry.
    await sleep(4500)
    assert.equal(restarts, 2)
    assert.equal(tools.size, 0)
    console.log('ok — startup recovery, disconnect status, resubscription, no replay, unload')
  } finally {
    await unload()
    await unlink(bin)
    await unlink(calls).catch(() => {})
    await rmdir(dir)
  }
}
