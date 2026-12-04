// Routing for server-initiated frames from termcp.
//
// PURE, AND SEPARATE FROM THE HOST, because the interesting decision is which of
// three things a frame means — and that decision should be readable and testable
// without a live termcp, a child process, or a cordis context.
//
// THE UNKNOWN CASE IS THE POINT. termcp owns this vocabulary and will grow it: an
// extension's template changing, an extension being enabled or parked, a peer
// speaking. None of those is listed here by name, because a list of names has to be
// updated in two repositories every time one is added. What is recognised is the
// shape of the question:
//
//   a peer's own frame       → the agents read it; nothing is remounted
//   a state transition       → the agents read it, and the mount set is recomputed
//   anything else under the  → the mount set is recomputed
//   termcp prefix
//
// A method this build has never seen still means "something on the termcp side
// moved", which is exactly when a remount is worth its cost. The cost of guessing
// wrong is one reconcile pass that finds nothing to do; the cost of dropping is a
// mount that silently stops matching its declaration.

/** Every server-initiated frame termcp sends names itself under this prefix. */
const NOTIFY_PREFIX = 'notifications/termcp/'

/** dsh bounds a notice's one-line account at 120 chars; match it rather than trip it. */
const SUMMARY_MAX = 120

/**
 * @typedef {{ kind: 'peer' | 'state' | 'changed' | 'ignore', extension?: string, summary?: string, text?: string }} Routed
 */

/**
 * @param {{ method?: unknown, params?: any }} note one server-initiated JSON-RPC frame
 * @returns {Routed}
 */
export function routeNotification(note) {
  const method = note?.method
  if (typeof method !== 'string' || !method.startsWith(NOTIFY_PREFIX)) {
    return { kind: 'ignore' }
  }

  const params = note.params ?? {}
  // termcp names the extension `extension` in the envelope; `ext` is what a
  // subscription sends. Accept both rather than fail on a rename.
  const extension = String(params.extension ?? params.ext ?? 'unknown')

  if (method === `${NOTIFY_PREFIX}ext`) {
    const spoke = params.method ?? 'a frame'
    return {
      kind: 'peer',
      extension,
      summary: `termcp: ${extension} sent ${spoke}`,
      text:
        `termcp extension \`${extension}\` sent \`${spoke}\` on its own:\n\n` +
        indent(params.params === undefined ? '' : JSON.stringify(params.params, null, 2)),
    }
  }

  if (method === `${NOTIFY_PREFIX}ext_state`) {
    const state = params.state ?? 'in an unknown state'
    return {
      kind: 'state',
      extension,
      summary: `termcp: ${extension} is ${state}`,
      text: `termcp extension \`${extension}\` is now \`${state}\`.`,
    }
  }
  // Unrecognised, but under termcp's prefix: a change signal, not noise to drop.
  return { kind: 'changed', extension, summary: `termcp: ${extension} changed`, text: '' }
}

/** The `notice` source for one routed frame: one line in the transcript, payload behind it. */
export function noticeSource(routed) {
  return { kind: 'termcp', form: 'notice', summary: bound(routed.summary ?? '') }
}

/** A user-role message carrying one routed frame. */
export function messageFor(routed, id) {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text: routed.text || routed.summary || '' }],
    source: noticeSource(routed),
  }
}

function bound(text) {
  return text.length <= SUMMARY_MAX ? text : `${text.slice(0, SUMMARY_MAX - 1)}…`
}

function indent(text) {
  return text ? text.split('\n').map((line) => `  ${line}`).join('\n') : '  (no payload)'
}
