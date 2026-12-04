import { join } from 'node:path'

// Where a scene's dsh config comes from, and what one looks like.
//
// AN EXTENSION DIRECTORY HOLDS BOTH HALVES OF ONE THING:
//
//   ~/.termcp/extensions/analysis/
//     config.toml          termcp's half: how to start it, what it speaks
//     config.local.toml    termcp's half: this machine's values
//     dsh/index.mjs        dsh's half: what to mount in the harness
//
// termcp never looks inside `dsh/` — `Store.List()` only sees directories that hold a
// `config.toml` — so the two runtimes share a directory without sharing a contract.
// Copying the folder installs both; deleting it removes both.
//
// THE DIRECTORY NAME IS THE SCENE NAME. It is already unique and human-chosen, and it
// is what termcp calls the extension, so a second name inside the folder could only
// disagree with it.
//
// A SCENE IS A NAMED SET OF TWO THINGS, and they are deliberately separate:
//
//   plugins   what this process mounts
//   session   where the events that name this scene are delivered
//
// A scene with plugins and no session is a purely passive mount. A scene with a
// session and no plugins is an empty inbox. Neither is an error.

/**
 * @typedef {{ name: string, config?: unknown }} ScenePlugin
 *
 * @typedef {object} Scene
 * @property {string} name          matches the termcp extension name when that source is used
 * @property {string} [session]     session id events are delivered to; omitted means broadcast
 * @property {string} [cwd]         working directory a session is created with
 * @property {boolean} createSession  false = deliver only to a session that already exists
 * @property {ScenePlugin[]} plugins
 */

/**
 * Read the scenes a config declares. Throws on a malformed one rather than dropping
 * it: this is the operator's own file, a typo in it is a five-second fix, and a scene
 * that silently did not load is exactly the failure this plugin exists to avoid.
 *
 * @param {unknown} config the plugin config
 * @returns {Scene[]}
 */
export function readScenes(config) {
  const list = config?.scenes
  if (list === undefined || list === null) return []
  if (!Array.isArray(list)) throw new Error('dsh-termcp: config.scenes must be a list')

  const seen = new Set()
  const out = []
  for (const [index, raw] of list.entries()) {
    const at = `config.scenes[${index}]`
    if (!raw || typeof raw !== 'object') throw new Error(`dsh-termcp: ${at} must be a map`)

    const name = typeof raw.name === 'string' ? raw.name.trim() : ''
    if (!name) throw new Error(`dsh-termcp: ${at}.name is required`)
    if (seen.has(name)) throw new Error(`dsh-termcp: ${at}.name repeats "${name}": each scene appears once`)
    seen.add(name)

    if (raw.plugins !== undefined && raw.plugins !== null && !Array.isArray(raw.plugins)) {
      throw new Error(`dsh-termcp: ${at}.plugins must be a list`)
    }

    const plugins = []
    for (const [j, entry] of (raw.plugins ?? []).entries()) {
      const pluginAt = `${at}.plugins[${j}]`
      const plugin = typeof entry === 'string' ? { name: entry } : entry
      if (!plugin || typeof plugin !== 'object') throw new Error(`dsh-termcp: ${pluginAt} must be a name or a map`)
      const pluginName = typeof plugin.name === 'string' ? plugin.name.trim() : ''
      if (!pluginName) throw new Error(`dsh-termcp: ${pluginAt}.name is required`)
      plugins.push({ name: pluginName, config: plugin.config ?? {} })
    }

    const session = typeof raw.session === 'string' ? raw.session.trim() : ''
    const cwd = typeof raw.cwd === 'string' ? raw.cwd.trim() : ''

    out.push({
      name,
      session: session || undefined,
      cwd: cwd || undefined,
      createSession: raw.createSession !== false,
      plugins,
    })
  }
  // ONE SESSION ID, ONE CWD. dsh keys a session's identity by its id but its storage by
  // its cwd, so the same id under two cwds becomes two files on disk — and from then on
  // every `list()` in that profile throws "duplicate session id". Two scenes may share a
  // session (that is how several extensions feed one inbox), but only if they agree about
  // where it lives; a disagreement is a config error, not something to resolve at runtime.
  const cwdOf = new Map()
  for (const scene of out) {
    if (!scene.session) continue
    const known = cwdOf.get(scene.session)
    if (known === undefined) {
      cwdOf.set(scene.session, scene.cwd)
      continue
    }
    if (known !== scene.cwd) {
      throw new Error(
        `dsh-termcp: session "${scene.session}" is declared with two different cwds ` +
          `(${known ?? '(none)'} and ${scene.cwd ?? '(none)'}). A session lives in exactly one ` +
          'directory; give the scenes one cwd, or give them different session names.',
      )
    }
  }

  return out
}

/**
 * The flat mount set a list of scenes asks for.
 *
 * One plugin, one fiber: two scenes naming the same plugin mount it once. The first
 * declaration's config wins, because the alternative — merging two configs — has no
 * rule that could be called correct.
 *
 * @param {Scene[]} scenes
 * @returns {{ want: Map<string, ScenePlugin>, clashes: string[] }}
 */
export function mountsFromScenes(scenes) {
  const want = new Map()
  const clashes = []
  for (const scene of scenes) {
    for (const plugin of scene.plugins) {
      const existing = want.get(plugin.name)
      if (!existing) {
        want.set(plugin.name, plugin)
        continue
      }
      if (JSON.stringify(existing.config) !== JSON.stringify(plugin.config)) {
        clashes.push(`${plugin.name} (${scene.name} disagrees with an earlier scene)`)
      }
    }
  }
  return { want, clashes }
}

/**
 * The scene a termcp extension belongs to. Extension names and scene names are the
 * same namespace, so this is a lookup rather than a mapping table.
 *
 * @param {Scene[]} scenes
 * @param {string} extension
 * @returns {Scene | undefined}
 */
export function sceneFor(scenes, extension) {
  return scenes.find((scene) => scene.name === extension)
}

/**
 * The scenes a set of termcp extensions declares, read out of their own `config.toml`.
 *
 * THE EXTENSION FOLDER IS THE PACKAGE, and `config.toml` is its manifest: termcp's half
 * (how to start it, what it speaks) and dsh's half (`[dsh]`: what to mount here). One
 * file describes the whole thing, so an ext installed on another machine still says
 * what dsh should load — `read` is the only part that differs between "this disk" and
 * "the daemon's disk over MCP".
 *
 *   [dsh]
 *   plugins = ["./dsh/index.mjs"]
 *   session = "analysis"          # defaults to the extension's own name
 *   cwd     = "D:/proj"           # defaults to this process's cwd
 *
 * THE FOLDER CONVENTION IS THE DEFAULT VALUE OF THAT KEY, not a second mechanism: an
 * extension with no `[dsh]` table but with a `dsh/index.mjs` next to its config.toml
 * means exactly `plugins = ["./dsh/index.mjs"]`. Two spellings, one rule.
 *
 * Relatives resolve against the extension folder, so a spec that starts with `.` is
 * the ext's own file and everything else is a package name installed on this machine.
 *
 * @param {object} deps
 * @param {string[]} deps.names           extension names, as termcp lists them
 * @param {(name: string) => Promise<string>} deps.readConfig  that ext's config.toml text
 * @param {(name: string) => Promise<boolean>} [deps.hasConvention]  a `dsh/index.mjs` is next to it
 * @param {(ext: string, spec: string, text?: string) => Promise<string|undefined>} [deps.resolve]
 *   turns a spec into an importable module spec; the default joins it onto the folder
 * @param {(text: string) => unknown} deps.parse   TOML
 * @param {boolean} [deps.routingOnly]  read the document for its session, never its plugins
 * @param {(text: string) => void} [deps.warn]
 * @returns {Promise<Scene[]>}
 */
export async function readScenesFromManifests({
  names,
  readConfig,
  hasConvention = async () => false,
  resolve = async (ext, spec) => (spec.startsWith('.') ? { spec, ext } : spec),
  parse,
  routingOnly = false,
  warn = () => {},
}) {
  const raw = []
  for (const name of names) {
    let table
    let folder
    try {
      // The folder an ext's relative specs resolve against. Termcp derives it from the
      // name, so this only has to be told the root — see `folderFor` below.
      folder = name
      const document = parse(await readConfig(name))
      table = document?.dsh
      if (table !== undefined && (table === null || typeof table !== 'object' || Array.isArray(table))) {
        warn(`extension ${name}: [dsh] must be a table`)
        continue
      }
    } catch (err) {
      // A config.toml that will not parse is termcp's problem to report, not this
      // plugin's to shout about — but an ext with no dsh half must not become a scene.
      if (err?.code !== 'ENOENT') warn(`extension ${name}: cannot read its config.toml: ${err?.message ?? err}`)
      continue
    }

    // ROUTING ONLY, WHICH IS ALL A REMOTE SOURCE CAN BE. This reader was handed a document
    // but no way to reach the code the document names — and it does not need one: the dsh
    // half belongs to the dsh-termcp running on that machine, which is already mounting it.
    // What is wanted here is the routing — which session an extension's events belong to —
    // so a declared plugin list is neither resolved nor reported. The relay and the bridge
    // are two ends of one package; this side is the `term` client, not a second mounter.
    if (routingOnly) {
      if (table === undefined) continue
      raw.push({
        name,
        session: typeof table?.session === 'string' && table.session.trim() ? table.session.trim() : name,
        cwd: typeof table?.cwd === 'string' ? table.cwd.trim() : undefined,
        createSession: table?.createSession !== false,
        plugins: [],
      })
      continue
    }

    const declared = table?.plugins
    if (declared !== undefined && !Array.isArray(declared)) {
      warn(`extension ${name}: [dsh].plugins must be a list`)
      continue
    }
    let specs = declared
    if (specs === undefined) {
      if (!(await hasConvention(name).catch(() => false))) continue
      specs = ['./dsh/index.mjs']
    }

    const plugins = []
    for (const entry of specs) {
      const spec = typeof entry === 'string' ? entry : entry?.name
      if (typeof spec !== 'string' || !spec.trim()) {
        warn(`extension ${name}: [dsh].plugins entries must be names`)
        continue
      }
      const module = await resolve(name, spec.trim())
      if (module === undefined) continue
      // A resolver that answers `{ spec, ext }` is saying "this is a file inside that
      // extension folder" — the reader replaces it with whatever it can import.
      plugins.push({ name: module?.spec ?? module, config: entry?.config ?? {} })
    }
    // DECLARING A HALF AND HAVING ONE USABLE ARE DIFFERENT. A spec that resolves to nothing
    // still says this extension wants a scene — and the scene is also its session, which
    // is where its events go and does not need the plugin at all. So the drop happens on an
    // empty *declaration*, not on an empty result. (Locally the two coincide: `resolve`
    // answers a path or the mount fails later with a message naming the file.)
    if (specs.length === 0) continue

    raw.push({
      name,
      session: typeof table?.session === 'string' && table.session.trim() ? table.session.trim() : name,
      cwd: typeof table?.cwd === 'string' ? table.cwd.trim() : undefined,
      createSession: table?.createSession !== false,
      plugins,
    })
  }

  try {
    return readScenes({ scenes: raw })
  } catch (err) {
    warn(`an extension's [dsh] table does not describe a scene: ${err?.message ?? err}`)
    return []
  }
}

/**
 * Two lists of scenes, one list: an entry in `over` replaces the one with the same name
 * in `base`, and survives on its own otherwise.
 *
 * REPLACE, NOT MERGE. The plugin list is a set of things to mount, and there is no rule
 * for combining two of them that could be called correct — a half-and-half list would be
 * the one answer nobody wrote. The operator's file is the more specific one, so it wins
 * whole.
 *
 * @param {Scene[]} base
 * @param {Scene[]} over
 * @returns {Scene[]}
 */
export function overlayScenes(base, over) {
  if (over.length === 0) return base
  const byName = new Map(base.map((scene) => [scene.name, scene]))
  for (const scene of over) byName.set(scene.name, scene)
  // Re-validated as a whole: the one-session-one-cwd rule is about the list, and two
  // sources that each pass can still disagree with each other.
  return readScenes({ scenes: [...byName.values()] })
}

/**
 * `ls ext --all` prints one extension per line as `<name>\t<status>\t<handle>`, with
 * indented continuations and a trailing `next:` hint. A parked template is listed as
 * `disabled`.
 *
 * THIS EXISTS ONLY FOR THE REMOTE PATH. A local extension directory can be listed with
 * `readdir`, and parsing a display format to learn something the filesystem already
 * knows would be strictly worse. When the extensions live on another machine there is
 * no filesystem to list, and this line is the only index termcp offers.
 *
 * @param {string} body
 * @returns {string[]}
 */
export function listExtensionNames(body) {
  const names = []
  for (const line of String(body).split('\n')) {
    if (!line || line[0] === ' ' || line[0] === '\t' || line.startsWith('next:')) continue
    const [name, status] = line.split('\t')
    if (!name || status === 'disabled') continue
    names.push(name.trim())
  }
  return names
}

/**
 * The text of a `term` answer, without the envelope.
 *
 * Every reply is `TERM/1 <code> <reason>`, a `Path:` header, a blank line, then the body —
 * and the body is the only part any caller wants. A reply with no body (an error, a
 * directive that prints nothing) answers `''`.
 *
 * @param {string} text
 * @returns {string}
 */
export function termBody(text) {
  const raw = String(text ?? '')
  const at = raw.indexOf('\n\n')
  return at === -1 ? '' : raw.slice(at + 2)
}

/**
 * The scenes that live on termcp's machine, read through termcp itself.
 *
 * THE SAME READER AS THE FOLDER PATH, with different IO: `ls ext --all` is the directory
 * listing and `get ext <name> --template` is the file. That is not elegance for its own
 * sake — it is the only way to reach an extension directory on another host, and it is why
 * `readScenesFromManifests` takes its IO as arguments.
 *
 * WHAT THIS CANNOT DO, and must say rather than guess: the convention — an extension with a
 * `dsh/` folder and no `[dsh]` table — is invisible from here, because there is no
 * filesystem to look at. An extension that wants a scene on this side declares one.
 *
 * @param {object} deps
 * @param {(cmd: string) => Promise<string>} deps.call   runs one `term` line, returns its text
 * @param {(text: string) => unknown} deps.parse          TOML
 * @param {(text: string) => void} [deps.warn]
 * @param {Map<string, Promise<string>>} [deps.seen]   cache, so a document is fetched once
 * @returns {Promise<Scene[]>}
 */
export async function readScenesFromTermcp({ call, parse, warn = () => {}, seen = new Map() }) {
  const names = listExtensionNames(termBody(await call('ls ext --all')))
  return readScenesFromManifests({
    names,
    // ASKED ONCE PER NAME, EVER. A pass runs on every `term` call (index.mjs), and reading a
    // document is one round trip per extension — so a machine with ten of them would cost
    // eleven calls every time the model used the tool. The document of a remote extension
    // changes when somebody edits it on that machine, which is a restart's worth of
    // difference and not something a pass can be woken by.
    //
    // THE PROMISE IS CACHED, NOT THE TEXT, because the fetch awaits. Caching the text after
    // it arrives would leave the window between `has` and `set` open, and two passes in it
    // would each fetch — harmless (they get the same bytes) but a round trip nobody needs.
    // Storing the promise closes it: the second caller awaits the first caller's fetch.
    //
    // `seen` lives as long as the plugin does, so the invalidation is a restart. Dropping
    // one name from it on that name's `ext_state` would be the finer rule, if an operator
    // ever edits a `[dsh]` table while both sides are running.
    //
    // A DOCUMENT TERMCP WILL NOT RENDER IS NOT THIS SIDE'S ERROR, and this is where that is
    // decided: `get ext <n> --template` answers 400 for an extension it cannot describe (a
    // parked one, a broken one), and an empty document parses to no `[dsh]` table, which is
    // exactly "no scene here". Asking about every extension on that machine is the point —
    // there is no cheap marker for `[dsh]` in `ls ext` — so a refusal is an answer, not a
    // fault to report.
    readConfig: (name) => {
      let pending = seen.get(name)
      if (pending === undefined) {
        pending = call(`get ext ${name} --template`).catch(() => '')
        seen.set(name, pending)
      }
      return pending.then(termBody)
    },
    // See the `routingOnly` branch: an extension's code is on the machine termcp runs on,
    // and the dsh-termcp there is the one that mounts it.
    routingOnly: true,
    parse,
    warn,
  })
}
