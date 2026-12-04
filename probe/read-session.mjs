// dsh writes one zstd FRAME per append. `zstdDecompressSync` decodes only the first,
// which makes a busy session look empty — a trap worth keeping: it cost an hour of
// chasing a delivery bug that did not exist.
import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'

function readSession(path) {
  const buf = readFileSync(path)
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const starts = []
  let i = 0
  while ((i = buf.indexOf(magic, i)) !== -1) {
    starts.push(i)
    i += 4
  }
  const out = []
  for (const [n, at] of starts.entries()) {
    const end = starts[n + 1] ?? buf.length
    try {
      out.push(zstdDecompressSync(buf.subarray(at, end)).toString('utf8'))
    } catch {
      // A torn tail is expected while a writer is live.
    }
  }
  return out
    .join('')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l)
      } catch {
        return { raw: l }
      }
    })
}

// CLI: `node probe/read-session.mjs <session-id> [project-dir]` prints one session's events.
if (process.argv[1]?.endsWith('read-session.mjs')) {
  const [, , id, project] = process.argv
  const root = `${process.env.USERPROFILE ?? process.env.HOME}/.dsh/sessions`
  const events = readSession(`${root}/${project ?? '_no-cwd'}/${id}/session.v3.jsonl.zstd`)
  const text = (c) => (c ?? []).map((b) => b.text ?? '').join('')
  for (const e of events) {
    if (e.type === 'agent/inbox/spliced' && e.data?.inserted?.length) {
      console.log(`[in]  ${JSON.stringify(e.data.inserted[0].source)} ${text(e.data.inserted[0].content).split('\n')[0]}`)
    } else if (e.type === 'assistant/message') {
      const t = text(e.data?.message?.content)
      if (t.trim()) console.log(`[out] ${t.slice(0, 200)}`)
    } else if (/turn\/(start|end)/.test(e.type)) {
      console.log(`[--]  ${e.type} ${JSON.stringify(e.data).slice(0, 140)}`)
    }
  }
}
