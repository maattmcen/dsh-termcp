// A folder written while the host is running: does it become a mount?
//
// This is the question the 5-second poll rests on, and the answer is not the obvious one.
// termcp does NOT watch its extension directory — measured, a hand-written folder produced
// no notification at all for 45 s. What makes it real is a read: `Status()` runs the first
// pass for an extension it has recorded nothing about, so `ls ext` is the only handle there
// is. That is why `loadScenes` nudges with one before it scans.
//
// The probe drives the REAL plugin against the REAL daemon and a stub cordis context, and
// reads the host's own trace file, which is the account that cannot drift from what the
// host did.
//
//   node probe/event-driven.mjs
import { mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const HOST = '127.0.0.1'
const PORT = process.env.TERMCP_PORT ?? '18765'
const NAME = 'zz-ev'
const DIR = join(homedir(), '.termcp', 'extensions', NAME)
const TRACE = join(tmpdir(), `dsh-termcp-ev-${process.pid}.log`)
const NL = String.fromCharCode(10)
const fwd = (p) => p.split(String.fromCharCode(92)).join('/')

let failed = false
const check = (ok, what, extra) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${extra === undefined ? '' : ` — ${extra}`}`)
  if (!ok) failed = true
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── the smallest host the plugin needs ──────────────────────────────────────
const effects = []
const ctx = {
  logger: { info() {}, warn() {}, debug() {} },
  tools: {
    registrations: new Map(),
    register(def) {
      ctx.tools.registrations.set(def.name, def)
      return () => ctx.tools.registrations.delete(def.name)
    },
    get: (n) => ctx.tools.registrations.get(n),
    definitions: () => [...ctx.tools.registrations.values()],
    view: () => ({ visible: [], registrations: [], knownNames: [], restrictableNames: [] }),
    execute: async () => ({ results: [] }),
  },
  effect(fn, label) {
    const dispose = fn()
    effects.push({ label, dispose })
    return () => {}
  },
  inject() {
    return { dispose() {} }
  },
  get: () => undefined,
  fiber: { getEffects: () => effects },
  plugin() {
    return { dispose() {} }
  },
  extend: () => ctx,
}

process.env.DSH_TERMCP_DEBUG = TRACE
await rm(TRACE, { force: true })
const { apply } = await import('../index.mjs')

await rm(DIR, { recursive: true, force: true })
await apply(ctx, { host: HOST, port: Number(PORT), bridge: { mode: 'off' } })
await sleep(1500)
console.log('     host up')

// ── the folder appears, after the host is already running ───────────────────
await mkdir(join(DIR, 'dsh'), { recursive: true })
await writeFile(join(DIR, 'dsh', 'index.mjs'), ['export const name = "ev"', 'export function apply() {}'].join(NL), 'utf8')
const t0 = Date.now()
await writeFile(
  join(DIR, 'config.toml'),
  [
    `name = "${NAME}"`,
    'target = "internal"',
    'enabled = true',
    'resident = true',
    `command = "${fwd(process.execPath)}"`,
    'mode = "pipe"',
    `args = ["${fwd(join(DIR, '..', 'zz-probe', 'peer.mjs'))}"]`,
    '',
    '[dsh]',
    'plugins = ["./dsh/index.mjs"]',
    `session = "${NAME}"`,
    '',
  ].join(NL),
  'utf8',
)
console.log('     folder written at t=0')

// THE TRIGGER. There is no timer, on purpose: a pass needs a reason, and the reasons are
// the start, an `ext_state`, a read of the status route, and a `term` call. A headless boot
// has no card, so the last one is the only reason that is guaranteed to happen — and it is
// the one this probe uses, by asking for the tool the model would call.
const tool = ctx.tools.get('term')
check(tool !== undefined, 'the host registered its one tool')
await sleep(300)
await tool.execute({ cmd: 'help' }, { signal: undefined }).catch(() => {})
console.log('     called `term` (the model\'s own read)')

// 20 seconds: long enough for the pass, short enough that it cannot be luck.
let mountedAt
for (let i = 0; i < 40; i++) {
  await sleep(500)
  const trace = await readFile(TRACE, 'utf8').catch(() => '')
  if (trace.includes(`mounted ${DIR}`)) {
    mountedAt = Date.now() - t0
    break
  }
}
check(mountedAt !== undefined, 'a folder written while the host runs is mounted', mountedAt === undefined ? 'never' : `${mountedAt} ms`)
check(
  mountedAt !== undefined && mountedAt < 20_000,
  'and on the next pass, not on a clock',
  mountedAt === undefined ? 'n/a' : `${mountedAt} ms`,
)

const trace = await readFile(TRACE, 'utf8').catch(() => '')
check(trace.includes('info mounted'), 'the host recorded it itself', trace.split(NL).filter(Boolean).length + ' trace lines')

await rm(DIR, { recursive: true, force: true })
// Another read, which is what notices a folder that is gone.
await tool.execute({ cmd: 'help' }, { signal: undefined }).catch(() => {})
await sleep(2000)
const after = await readFile(TRACE, 'utf8').catch(() => '')
check(after.includes(`unmounted ${DIR}`), 'and removing it unmounts it')

for (const { dispose } of effects.reverse()) {
  try {
    await dispose?.()
  } catch {}
}
await rm(TRACE, { force: true })
console.log(failed ? 'FAILED' : 'ok — a folder written at runtime mounts, and its removal unmounts')
process.exitCode = failed ? 1 : 0
