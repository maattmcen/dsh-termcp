// The routing check: which termcp notification means what.
//
// The load-bearing case is the last one — a method this build has never seen must
// still trigger a remount, because termcp owns that vocabulary and grows it.
import { randomUUID } from 'node:crypto'
import { routeNotification, messageFor, noticeSource } from './events.mjs'

let failed = false
const assert = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failed = true
}

// ── a peer speaking ──────────────────────────────────────────────────────────
{
  const r = routeNotification({
    method: 'notifications/termcp/ext',
    params: { extension: 'uniTerm', method: 'notifications/message', params: { level: 'info', data: 'hi' } },
  })
  assert(r.kind === 'peer', 'a peer frame routes as peer')
  assert(r.text.includes('uniTerm') && r.text.includes('hi'), 'the payload is in the text')
  assert(r.summary.length <= 120, 'the summary respects the notice bound')
}

// ── an extension changing state ──────────────────────────────────────────────
{
  const r = routeNotification({
    method: 'notifications/termcp/ext_state',
    params: { extension: 'uniTerm', state: 'unavailable' },
  })
  assert(r.kind === 'state', 'a state transition routes as state')
  assert(r.text.includes('unavailable'), 'the new state is named')
}

// ── a method this build has never seen ───────────────────────────────────────
{
  for (const method of ['notifications/termcp/ext_changed', 'notifications/termcp/ext_enabled', 'notifications/termcp/anything']) {
    const r = routeNotification({ method, params: { extension: 'uniTerm' } })
    assert(r.kind === 'changed', `${method} routes as changed (a remount, not a drop)`)
  }
}

// ── everything else is not ours ──────────────────────────────────────────────
{
  assert(routeNotification({ method: 'notifications/tools/list_changed' }).kind === 'ignore', 'a standard MCP notification is ignored')
  assert(routeNotification({ id: 7, result: {} }).kind === 'ignore', 'a response is ignored')
  assert(routeNotification({}).kind === 'ignore', 'an empty frame is ignored')
  assert(routeNotification({ method: 'notifications/termcp' }).kind === 'ignore', 'a near-prefix is ignored')
}

// ── the message handed to an agent ───────────────────────────────────────────
{
  const r = routeNotification({
    method: 'notifications/termcp/ext',
    params: { extension: 'x', method: 'notifications/progress', params: { done: 3 } },
  })
  const m = messageFor(r, 'id-1')
  assert(m.id === 'id-1' && m.role === 'user', 'the message is a user message with the given id')
  assert(Array.isArray(m.content) && m.content[0].type === 'text', 'the content is one text block')
  assert(m.source.kind === 'termcp' && m.source.form === 'notice', 'the source is a termcp notice')
  assert(typeof m.source.summary === 'string' && m.source.summary.length <= 120, 'the notice summary is bounded')
}

// ── a long summary is cut, not rejected ──────────────────────────────────────
{
  const long = 'z'.repeat(400)
  const s = noticeSource({ summary: `termcp: ${long}` })
  assert(s.summary.length <= 120 && s.summary.endsWith('…'), 'an over-long summary is ellipsized')
}



// ── the identity dsh's inbox demands ────────────────────────────────────────
// A message's id is not decoration. dsh's inbox THROWS on two pending messages that share
// one, and `inject` is called from a notification handler — where a throw means the frame
// is dropped in silence, with the model never seeing it. So each frame must arrive with an
// id nothing else can produce.
{
  const routed = routeNotification({ method: 'notifications/termcp/ext', params: { extension: 'x', method: 'notifications/acme/job' } })
  const ids = new Set()
  for (let i = 0; i < 200; i += 1) {
    const id = randomUUID()
    ids.add(messageFor(routed, id).id)
  }
  assert(ids.size === 200, 'two hundred frames arrive with two hundred distinct ids')
}

if (failed) process.exitCode = 1
else console.log('ok — notification routing verified')
