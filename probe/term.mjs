// Calling an extension's tool, on either side of termcp's payload change.
//
// THE TWO SPELLINGS ARE MUTUALLY EXCLUSIVE, and both builds are in use:
//
//   dist/termcp-dev.exe (before 943c6198)   call <h> <tool> {"a":1}     args: REFUSED
//   HEAD and later                          call <h> <tool>  + args:[{…}]  inline REFUSED
//
// So the probes ask for the new form and fall back to the old one when the daemon refuses
// it. That is a migration shim, not a design: delete `legacy` once nothing older than
// 943c6198 is in service. It lives in one file so there is one thing to delete.
//
// `create ext` IS NOT IN THIS CATEGORY — both builds take `--template`, so the bridge's own
// registration needs no fallback at all. Only `call` changed incompatibly.
//
// The refusal is what makes the fallback safe rather than a guess — both builds answer a
// spelling they do not know with an explicit error naming the one they do.

/**
 * Call one tool on an extension channel, whichever payload spelling this daemon takes.
 *
 * @param {(cmd: string, extra?: object) => Promise<string>} term  the probe's own helper
 * @param {string} handle
 * @param {string} tool
 * @param {object} [args]  the tool's arguments; omitted means no payload at all
 * @returns {Promise<string>} the reply text
 */
export async function callTool(term, handle, tool, args) {
  const line = `call ${handle} ${tool}`
  if (args === undefined) return term(line)
  const modern = await term(line, { args: [args] })
  if (!/Error-Code: invalid_argument|Usage: call /.test(modern)) return modern
  // The daemon predates the change: the table goes inline, and it is the only form it has.
  return term(`${line} ${JSON.stringify(args)}`)
}
