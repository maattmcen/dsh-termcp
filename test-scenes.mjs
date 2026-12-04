// What a scene is, where it comes from, and what it asks for.
//
// THE SOURCES ARE NOT THE POINT. Two of them exist — an extension's own `config.toml`,
// and this plugin's config for whatever an operator wants to add by hand — and both
// produce the same `Scene[]`, so nothing downstream can tell which one it got.
import { readScenes, mountsFromScenes, sceneFor, readScenesFromManifests, readScenesFromTermcp, termBody, listExtensionNames, overlayScenes } from './scenes.mjs'
import { parse as parseToml } from 'smol-toml'

let failed = false
const assert = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failed = true
}

const NL = String.fromCharCode(10)
const toml = (...lines) => [...lines, ''].join(NL)

// ── the config source ────────────────────────────────────────────────────────
{
  const scenes = readScenes({
    scenes: [
      { name: 'a', plugins: ['p1'] },
      { name: 'b', session: 's', cwd: 'D:/w', createSession: false, plugins: [{ name: 'p2', config: { n: 1 } }] },
      { name: 'c', plugins: [] },
    ],
  })
  assert(scenes.length === 3, 'every entry becomes a scene')
  assert(scenes[0].session === undefined, 'no session means broadcast, not a guess')
  assert(scenes[0].createSession === true, 'creating a session is the default')
  assert(scenes[1].createSession === false, 'and can be turned off')
  assert(scenes[1].plugins[0].config.n === 1, "a plugin's config comes through")
  assert(scenes[2].plugins.length === 0, 'a scene may mount nothing')
}

// ── a malformed config is an error, not a silent drop ───────────────────────
{
  for (const [what, config] of [
    ['a non-list', { scenes: 'nope' }],
    ['an entry that is not a map', { scenes: ['nope'] }],
    ['a scene with no name', { scenes: [{ plugins: [] }] }],
    ['a repeated name', { scenes: [{ name: 'x' }, { name: 'x' }] }],
    ['a non-list plugins', { scenes: [{ name: 'x', plugins: 'nope' }] }],
    ['a plugin with no name', { scenes: [{ name: 'x', plugins: [{ config: {} }] }] }],
  ]) {
    let threw = false
    try {
      readScenes(config)
    } catch {
      threw = true
    }
    assert(threw, `${what} is refused`)
  }
}

// ── an extension's config.toml declares its dsh half ────────────────────────
{
  const docs = {
    analysis: toml('[dsh]', 'plugins = ["./dsh/index.mjs", "@acme/hook"]', 'session = "inbox"', 'cwd = "D:/proj"'),
    quiet: toml('command = "x"'),
  }
  const scenes = await readScenesFromManifests({
    names: ['analysis', 'quiet'],
    readConfig: async (name) =>
      name in docs ? docs[name] : Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
    parse: parseToml,
    resolve: async (ext, spec) => (spec.startsWith('.') ? `/ext/${ext}/${spec.slice(2)}` : spec),
  })
  assert(scenes.length === 1, 'an ext with no [dsh] table is not a scene')
  assert(scenes[0].name === 'analysis', 'the ext name is the scene name')
  assert(scenes[0].session === 'inbox', 'and [dsh].session reaches the scene')
  assert(scenes[0].cwd === 'D:/proj', 'as does cwd')
  assert(scenes[0].plugins[0].name === '/ext/analysis/dsh/index.mjs', 'a relative spec resolves inside the ext folder')
  assert(scenes[0].plugins[1].name === '@acme/hook', 'a bare spec stays a package name')
}

// ── the folder convention is the default value of `plugins` ─────────────────
{
  const scenes = await readScenesFromManifests({
    names: ['convention', 'bare'],
    readConfig: async () => toml('command = "x"'),
    hasConvention: async (name) => name === 'convention',
    parse: parseToml,
    resolve: async () => '/wherever',
  })
  assert(scenes.length === 1 && scenes[0].name === 'convention', 'a dsh/index.mjs with no [dsh] table is the whole declaration')
  assert(scenes[0].session === 'convention', 'and its session defaults to the ext name')
}

// ── a malformed or half-written table is reported, not mounted ──────────────
{
  const warns = []
  const scenes = await readScenesFromManifests({
    names: ['stringy', 'noparse', 'empty'],
    readConfig: async (name) => {
      if (name === 'noparse') return 'not = [valid'
      if (name === 'stringy') return toml('[dsh]', 'plugins = "nope"')
      return toml('[dsh]', 'plugins = []')
    },
    parse: parseToml,
    warn: (t) => warns.push(t),
  })
  assert(scenes.length === 0, 'none of them becomes a scene')
  assert(warns.some((w) => w.includes('must be a list')), 'a non-list plugins is named')
  assert(warns.some((w) => w.includes('cannot read its config.toml')), 'and an unparseable file')
}

// ── the remote index: `ls ext` lines ────────────────────────────────────────
{
  const names = listExtensionNames(toml('a\tavailable\th:1', 'b\tdisabled\t-', '    → hint', 'next: x'))
  assert(names.join() === 'a', 'enabled extensions only, no hint lines')
}

// ── the operator's own config wins by name, whole ───────────────────────────
{
  const base = readScenes({ scenes: [{ name: 'analysis', session: 'analysis', plugins: ['./a.mjs'] }] })
  const over = readScenes({
    scenes: [{ name: 'analysis', session: 'mine', cwd: 'D:/proj', plugins: ['@acme/hook'] }],
  })
  const merged = overlayScenes(base, over)
  assert(merged.length === 1, 'a name in both lists stays one scene')
  assert(merged[0].session === 'mine', 'the override replaces the scene rather than merging into it')
  assert(merged[0].plugins[0].name === '@acme/hook', 'including its plugin list')

  const added = overlayScenes(base, readScenes({ scenes: [{ name: 'remote', session: 'r', plugins: ['@acme/x'] }] }))
  assert(added.length === 2, 'a scene only the operator names is still mounted')
}

// ── two sources that each pass can still disagree about a cwd ───────────────
{
  const base = readScenes({ scenes: [{ name: 'a', session: 'shared', cwd: 'D:/one', plugins: [] }] })
  const over = readScenes({ scenes: [{ name: 'b', session: 'shared', cwd: 'D:/two', plugins: [] }] })
  let threw = ''
  try {
    overlayScenes(base, over)
  } catch (err) {
    threw = err.message
  }
  assert(threw.includes('two different cwds'), 'the whole-list rule is checked after merging, not per source')
}

// ── one session id, one cwd ─────────────────────────────────────────────────
// dsh stores a session under a directory derived from its cwd while keying its identity
// by the id alone. The same id under two cwds is two files, and from then on every
// `list()` in the profile throws. Two scenes feeding one inbox is a feature; two scenes
// disagreeing about where that inbox lives is a config error worth failing on.
{
  const ok = readScenes({
    scenes: [
      { name: 'a', session: 'shared', cwd: 'D:/p', plugins: [] },
      { name: 'b', session: 'shared', cwd: 'D:/p', plugins: [] },
    ],
  })
  assert(ok.length === 2, 'two scenes may feed one session when they agree on its cwd')

  const okNone = readScenes({
    scenes: [
      { name: 'a', session: 'shared', plugins: [] },
      { name: 'b', session: 'shared', plugins: [] },
    ],
  })
  assert(okNone.length === 2, 'and when neither names one')

  for (const [what, scenes] of [
    ['two different cwds', [
      { name: 'a', session: 'shared', cwd: 'D:/p1', plugins: [] },
      { name: 'b', session: 'shared', cwd: 'D:/p2', plugins: [] },
    ]],
    ['one cwd and one none', [
      { name: 'a', session: 'shared', cwd: 'D:/p1', plugins: [] },
      { name: 'b', session: 'shared', plugins: [] },
    ]],
  ]) {
    let threw = ''
    try {
      readScenes({ scenes })
    } catch (err) {
      threw = err.message
    }
    assert(threw.includes('two different cwds'), `one session with ${what} is refused`)
  }

  const apart = readScenes({
    scenes: [
      { name: 'a', session: 's1', cwd: 'D:/p1', plugins: [] },
      { name: 'b', session: 's2', cwd: 'D:/p2', plugins: [] },
    ],
  })
  assert(apart.length === 2, 'different sessions may live in different places')
}

// ── one plugin, one fiber ───────────────────────────────────────────────────
{
  const { want, clashes } = mountsFromScenes(
    readScenes({
      scenes: [
        { name: 'a', plugins: ['shared', { name: 'own', config: { n: 1 } }] },
        { name: 'b', plugins: ['shared'] },
      ],
    }),
  )
  assert(want.size === 2, 'a plugin two scenes name is mounted once')
  assert(want.get('own').config.n === 1, "a single scene's config reaches the mount")

  const disagreeing = mountsFromScenes(
    readScenes({
      scenes: [
        { name: 'a', plugins: [{ name: 'x', config: { n: 1 } }] },
        { name: 'b', plugins: [{ name: 'x', config: { n: 2 } }] },
      ],
    }),
  )
  assert(disagreeing.clashes.length === 1, 'two configs for one plugin are reported, not merged')
}

// ── a scene is found by the extension's name ────────────────────────────────
{
  const scenes = readScenes({ scenes: [{ name: 'analysis', session: 'inbox', plugins: [] }] })
  assert(sceneFor(scenes, 'analysis')?.session === 'inbox', 'the ext name is the lookup key')
  assert(sceneFor(scenes, 'other') === undefined, 'and an unknown ext has no scene')
}

// ── the same scene, read through termcp ─────────────────────────────────────
//
// This is the remote path: no filesystem to scan, so `ls ext` is the directory listing and
// `get ext --template` is the file. The reader is shared, which is the point — the only
// difference is where the bytes come from.
{
  const answers = {
    'ls ext --all':
      'TERM/1 200 OK\nPath: ls ext --all\n\n' +
      'analysis\tavailable\t83a5:1\t\n    → get 83a5:1 tools\nuniTerm\tavailable\tb0b9\t\ncode-mode\tdisabled\t-\t\nnext: x\n',
    'get ext analysis --template':
      'TERM/1 200 OK\nPath: get ext analysis --template\n\n' +
      'name = "analysis"\n\n[dsh]\nplugins = ["./dsh/index.mjs"]\nsession = "inbox"\n',
    'get ext uniTerm --template':
      'TERM/1 200 OK\nPath: get ext uniTerm --template\n\nname = "uniTerm"\n',
  }
  const asked = []
  const warnings = []
  const scenes = await readScenesFromTermcp({
    call: async (cmd) => {
      asked.push(cmd)
      if (!(cmd in answers)) throw new Error(`no extension is named "${cmd.replace(/^get ext | --template$/g, '')}"`)
      return answers[cmd]
    },
    parse: parseToml,
    warn: (text) => warnings.push(text),
  })

  assert(asked[0] === 'ls ext --all', 'the listing comes first, because the names are its index')
  assert(asked.includes('get ext uniTerm --template'), 'every listed extension is asked for its document')
  assert(!asked.includes('get ext code-mode --template'), 'a disabled extension is not asked — it has no dsh half to find')

  assert(scenes.length === 1, 'one extension declares a dsh half, so there is one scene', JSON.stringify(scenes))
  assert(scenes[0]?.name === 'analysis', 'named by its extension')
  assert(scenes[0]?.session === 'inbox', 'and its session comes from the same [dsh] table as locally')
  assert(scenes[0]?.plugins.length === 0, 'and no plugin is resolved: the code is on the other machine')
  assert(warnings.length === 0, 'with no warning either — a remote plugin list is not this side\'s to mount')
}

// A package spec is no different remotely: the relay and the bridge are two ends of one
// package, and the dsh-termcp on that machine is the one that mounts its extensions.
{
  const scenes = await readScenesFromTermcp({
    call: async (cmd) =>
      cmd === 'ls ext --all'
        ? 'TERM/1 200 OK\nPath: ls\n\na\tavailable\th:1\t\n'
        : 'TERM/1 200 OK\nPath: get\n\nname = "a"\n\n[dsh]\nplugins = ["@scope/half"]\n',
    parse: parseToml,
  })
  assert(scenes[0]?.plugins?.length === 0, 'a package spec is not mounted from a remote source either')
  assert(scenes[0]?.session === 'a', 'but the routing still arrives, defaulting to the extension name')
}

// A document termcp will not render is skipped without a word: this reader asks about every
// extension on that machine, so "not describable" is an answer, not a fault.
{
  const warnings = []
  const scenes = await readScenesFromTermcp({
    call: async (cmd) => {
      if (cmd === 'ls ext --all') return 'TERM/1 200 OK\nPath: ls\n\nbroken\tunavailable\t-\t\n'
      throw new Error('TERM/1 400 Bad Request\nError-Code: invalid_argument')
    },
    parse: parseToml,
    warn: (w) => warnings.push(w),
  })
  assert(scenes.length === 0, 'an extension whose document termcp refuses is not a scene')
  assert(warnings.length === 0, 'and it is not reported as this plugin\'s problem', warnings.join(' | '))
}

// TWO PASSES AT ONCE FETCH A DOCUMENT ONCE. `await` is a yield point, so a second pass can
// enter between "is it cached" and "cache it" — and it would fetch the same bytes again.
// The cache holds the promise for exactly that reason.
{
  const fetches = new Map()
  const seen = new Map()
  const bump = (cmd) => fetches.set(cmd, (fetches.get(cmd) ?? 0) + 1)
  const call = async (cmd) => {
    bump(cmd)
    await new Promise((r) => setTimeout(r, 20))
    if (cmd === 'ls ext --all') return 'TERM/1 200 OK\nPath: ls\n\na\tavailable\th:1\t\n'
    return 'TERM/1 200 OK\nPath: get\n\nname = "a"\n\n[dsh]\nsession = "inbox"\n'
  }
  const [one, two] = await Promise.all([
    readScenesFromTermcp({ call, parse: parseToml, seen }),
    readScenesFromTermcp({ call, parse: parseToml, seen }),
  ])
  assert(fetches.get('get ext a --template') === 1, 'two overlapping passes fetch a document once', String(fetches.get('get ext a --template')))
  assert(one[0]?.session === 'inbox' && two[0]?.session === 'inbox', 'and both get the same scene')
}

// The envelope is not part of the answer, and every reader of a `term` result has to agree.
{
  assert(termBody('TERM/1 200 OK\nPath: x\n\nbody\n') === 'body\n', 'the body starts after the blank line')
  assert(termBody('TERM/1 400 Bad Request\nPath: x\n') === '', 'an answer with no body is empty, not the header')
  assert(termBody('') === '', 'and nothing is nothing')
  assert(listExtensionNames(termBody('TERM/1 200 OK\nPath: x\n\na\tavailable\th:1\t\n')).join() === 'a',
    'which is why the listing is read from the body: the header would parse as an extension')
}

if (failed) process.exitCode = 1
else console.log('ok — scenes verified')
