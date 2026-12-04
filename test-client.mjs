// Loads the browser half the way dsh's module loader does: capture the
// registration, then run its factory with a stub `require`. Run with `npm test`.
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')

let failed = false
const assert = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failed = true
}

let reg
runInNewContext(source, {
  window: { __ModuleLoader__: { load: (r) => { reg = r } } },
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  fetch: () => new Promise(() => {}),
  Symbol, Object, console,
})
assert(reg?.id === 'dsh-termcp', 'bundle registers as dsh-termcp')

// A hook runtime just big enough to open a drawer: state lives across renders and a
// setter schedules one. Without it the drawer is unreachable and its contents untested.
let hook
const react = {
  useState(init) {
    const i = hook.cursor++
    if (!(i in hook.states)) hook.states[i] = typeof init === 'function' ? init() : init
    return [
      hook.states[i],
      (next) => {
        hook.states[i] = typeof next === 'function' ? next(hook.states[i]) : next
        hook.dirty = true
      },
    ]
  },
  useEffect: () => {},
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
}

/** Mount once, then re-render after every state change, the way React would. */
function mount(component) {
  hook = { states: [], cursor: 0, dirty: false }
  const run = () => {
    hook.cursor = 0
    hook.dirty = false
    hook.tree = component({})
  }
  run()
  return {
    get tree() {
      return hook.tree
    },
    act(fn) {
      for (let guard = 0; guard < 20; guard += 1) {
        fn()
        fn = () => {}
        if (!hook.dirty) break
        run()
      }
    },
  }
}
const mod = reg.factory((name) => {
  if (name === 'react') return react
  throw new Error(`unexpected require: ${name}`)
})

// Services are declared, never discovered: a real client context throws on a read that
// was not declared, so the list is part of the contract.
const WANT_INJECT = ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight']
assert(mod.inject.join() === WANT_INJECT.join(), `inject is ${mod.inject.join()}`)
assert(typeof mod.apply === 'function', 'apply is a function')

/** A client context that disposes like the real one, so the toggles can be exercised. */
function stub() {
  const registered = []
  const types = []
  const opened = []
  const disposers = []
  const ctx = {
    registered,
    types,
    opened,
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
      return d
    },
    // The dictionaries are captured, not stubbed: assertions then read the copy a person
    // actually sees, and a missing key shows up as its own name.
    locale: {
      register: (ns, dict) => {
        ctx.dict = dict
      },
      bind: (ns) => (key) => ctx.dict?.zh?.[key] ?? key,
    },
    slots: {
      inject: (name, fn) => fn(),
      register(options, component) {
        const entry = { options, component }
        registered.push(entry)
        return () => {
          const at = registered.indexOf(entry)
          if (at >= 0) registered.splice(at, 1)
        }
      },
    },
    sidebarRightTabs: { register: (definition) => { types.push(definition); return () => {} } },
    sidebarRight: { openTab: (kind, options) => opened.push({ kind, options }) },
    dict: undefined,
  }
  mod.apply(ctx)
  return ctx
}

/**
 * Every element of a given component in a rendered tree.
 *
 * Found by walking, not by position: a test that depends on where a card nests its
 * children breaks the next time the card is rearranged.
 */
function findAll(node, name, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, name, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  // A component (by function name) or a host element (by tag string) — the gear is a
  // plain <button>, and looking for it by tag is how a person would.
  if (node.type === name || (typeof node.type === 'function' && node.type.name === name)) out.push(node)
  findAll(node.children, name, out)
  return out
}

/** Every string in a rendered tree, so an assertion reads like the screen does. */
function text(node) {
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(text).join(' ')
  if (!node || typeof node !== 'object') return ''
  return text(node.children)
}

const slotNames = (ctx) => ctx.registered.map((r) => r.options.name).sort()
const slot = (ctx, name) => ctx.registered.find((r) => r.options.name === name)

// ── both entries on by default ───────────────────────────────────────────────
{
  const ctx = stub()
  assert(
    slotNames(ctx).join() ===
      ['conversation.session.header.utilities', 'main', 'settings.plugins.tab', 'sidebar.panellist', 'sidebar.right.pane.tab', 'sidebar.right.pane.tab.title'].join(),
    'a fresh install registers every surface',
  )
  // The rail icon and the panel are one entry: an icon that selects nothing, or a
  // panel nothing selects, are both a panel a person cannot reach.
  assert(slot(ctx, 'sidebar.panellist').options.id === slot(ctx, 'main').options.key, 'the rail icon selects the main panel')
  assert(slot(ctx, 'sidebar.panellist').options.id !== 'conversation', '`conversation` is reserved by dsh')

  // The terminal, and a gear. The gear's drawer is settings — where it points, and two
  // actions — never a status board: scenes and callback counts are the plugin's own
  // business and read as noise in a terminal.
  const tree = mount(slot(ctx, 'main').component).tree
  const flat = JSON.stringify(tree)
  assert(flat.includes('iframe'), 'the main panel renders the terminal')
  assert(!flat.includes('<input'), 'the drawer starts closed, so nothing is asked of the reader')
  for (const word of ['scenes', 'mounted', 'callbacks', 'subscribed']) {
    assert(!flat.includes(word), `the terminal shows no "${word}" counter`)
  }

  // ── the right column ───────────────────────────────────────────────────────
  assert(ctx.types.length === 1, 'one tab type is registered')
  const [type] = ctx.types
  const pane = slot(ctx, 'sidebar.right.pane.tab')
  const chip = slot(ctx, 'sidebar.right.pane.tab.title')
  assert(type.id === pane.options.key, 'the tab body is keyed by the type id')
  assert(type.id === chip.options.key, 'the tab chip is keyed by the type id')
  assert(type.kind === type.id, '`openTab` names the kind, which must address this type')
  assert(typeof type.title === 'function', 'the tab title is lazy, so a language switch follows')

  const paneTree = JSON.stringify(pane.component({}))
  assert(paneTree.includes('iframe'), 'the tab body renders the terminal')
  assert(!paneTree.includes('minHeight":420'), 'the tab body imposes no centre-panel floor')

  // ── the header entry point ─────────────────────────────────────────────────
  const header = slot(ctx, 'conversation.session.header.utilities')
  assert(typeof header.options.inject === 'function', 'the header action is handed its opener')
  const props = header.options.inject()
  assert(typeof props.open === 'function', 'the header action has an opener')
  props.open()
  assert(ctx.opened.length === 1, 'the header action opens a tab')
  assert(ctx.opened[0].kind === type.kind, `it opens "${ctx.opened[0].kind}", registered "${type.kind}"`)
  assert(header.component(props).type === 'button', 'the header action is a button')
  assert(typeof header.component(props).children[0]?.type === 'function', 'the header action carries a glyph')
}

// ── the gear shows the wiring, not settings ─────────────────────────────────
{
  const ctx = stub()
  const panel = mount(slot(ctx, 'main').component)
  const gear = findAll(panel.tree, 'button').find((b) => b.props['aria-expanded'] === false)
  assert(gear !== undefined, 'the terminal has a gear')

  assert(findAll(panel.tree, 'Wiring').length === 0, 'the drawer starts closed')

  panel.act(() => gear.props.onClick())
  const drawn = JSON.stringify(panel.tree)
  assert(findAll(panel.tree, 'Wiring').length === 1, 'the gear opens the drawer')
  assert(!drawn.includes('"input"'), 'the drawer does NOT offer the address — that is a setting')

  // The wiring view is driven directly, so what it renders is checked without a server.
  const [node] = findAll(panel.tree, 'Wiring')
  const { t } = node.props
  const tree = node.type({
    t,
    onRefresh: () => {},
    status: {
      scenes: [
        { ext: 'analysis', session: 'analysis', plugins: ['./fixture.mjs'] },
        { ext: 'uniTerm', session: null, plugins: [] },
      ],
      mounted: [{ name: './fixture.mjs', effects: ['fixture:real-run'] }],
    },
  })
  const shown = text(tree)
  assert(shown.includes('analysis') && shown.includes('uniTerm'), 'one row per ext')
  assert(shown.includes('./fixture.mjs'), 'a mounted plugin is named')
  assert(shown.includes('fixture:real-run'), 'its hooks are listed')
  assert(shown.includes('钩子 1'), 'the hook count comes from the ledger, not a second tally')
  assert(shown.includes('未指定'), 'an ext that named no session says so')
  assert(shown.includes('无插件'), 'an ext with nothing to mount says so')

  // A scene that declared a plugin cordis never mounted is the case worth seeing.
  const broken = text(node.type({
    t,
    onRefresh: () => {},
    status: { scenes: [{ ext: 'x', session: 'x', plugins: ['./gone.mjs'] }], mounted: [] },
  }))
  assert(broken.includes('未挂载'), 'a plugin that failed to import reads as not mounted')

  // ── the bridge row: whether any of the above is reachable ────────────────
  //
  // A healthy mount list next to a bridge that failed is the exact state this row
  // exists for — every plugin mounted, and the model unable to reach one tool.
  const withBridge = (bridge) =>
    text(node.type({
      t,
      onRefresh: () => {},
      status: { scenes: [], mounted: [], bridge },
    }))
  assert(withBridge({ state: 'mounted', mode: 'stdio', tools: 3 }).includes('stdio · 3 个工具'), 'a mounted bridge names its transport and tool count')
  const failed = withBridge({ state: 'failed', error: 'create ext failed' })
  assert(failed.includes('桥失败') && failed.includes('create ext failed'), 'a failed bridge carries the reason')
  assert(withBridge({ state: 'off' }).includes('桥已关'), 'a bridge turned off says so rather than looking absent')
  // And the row survives having no scenes at all, which is the state a fresh install is in.
  assert(withBridge({ state: 'starting' }).includes('启动中'), 'the bridge row renders even with nothing mounted')
}

// ── the settings card is where a person is asked things ─────────────────────
let settings
{
  const ctx = stub()
  const card = slot(ctx, 'settings.plugins.tab')
  assert(card.options.id === 'termcp', 'the settings page has its own id')
  assert(typeof card.options.label === 'function', 'the settings tab label is lazy')

  const tree = mount(card.component).tree
  const flat = JSON.stringify(tree)
  assert(flat.includes('终端地址'), 'the card offers the address')
  assert(flat.includes('侧栏图标') && flat.includes('对话头部按钮'), 'the card offers both entry switches')

  // The switches are found the way a person finds them — by the checkbox they render.
  // Found by walking, not by position.
  const toggles = findAll(tree, 'Toggle')
  assert(toggles.length === 2, 'two switches are rendered')
  settings = { ctx, toggles, card }
}

// ── a switch turns a surface off, for real ──────────────────────────────────
{
  const { ctx, toggles } = settings
  toggles[0].props.onChange(false) // entryMain
  assert(!slot(ctx, 'sidebar.panellist') && !slot(ctx, 'main'), 'switching the main entry off disposes it')
  assert(slot(ctx, 'settings.plugins.tab'), 'the settings page survives its own switch')
  assert(slot(ctx, 'conversation.session.header.utilities'), 'the other entry is untouched')

  toggles[0].props.onChange(true)
  assert(slot(ctx, 'sidebar.panellist') && slot(ctx, 'main'), 'switching it back on restores it')

  toggles[1].props.onChange(false) // entrySide
  assert(!slot(ctx, 'conversation.session.header.utilities'), 'switching the side entry off disposes it')
  assert(slot(ctx, 'main'), 'the main entry is untouched')
}

if (failed) process.exitCode = 1
else console.log('ok — browser half verified')
