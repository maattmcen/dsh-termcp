// Renders the Termcp panel so the layout can be reviewed without a browser. Not part
// of `npm test`: this is a look-at-it aid, and a test that asserts on markup it also
// prints is a test nobody reads.
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')

/** A daemon with two extensions wired in, one of them broken on purpose. */
const STATUS = {
  connection: { host: '127.0.0.1', port: 18765, connected: true, subscribed: true },
  scenes: [
    { ext: 'analysis', session: 'analysis', plugins: ['./analysis-hook.mjs', './report-hook.mjs'] },
    { ext: 'uniTerm', session: null, plugins: [] },
    { ext: 'scratch', session: 'scratch', plugins: ['./gone.mjs'] },
  ],
  mounted: [
    { name: './analysis-hook.mjs', effects: ['analysis:collect', 'analysis:publish'] },
    { name: './report-hook.mjs', effects: [] },
  ],
  effects: ['dsh-termcp.tool', 'dsh-termcp.mount', 'dsh-termcp.subscribe'],
}

/**
 * Renders one state of the panel.
 *
 * The hook order is the component's: `open`, `status`, `nonce`. Function components are
 * invoked while walking, so the drawer's contents are shown rather than named — none of
 * them use hooks, so there is nothing to lose by doing it.
 */
function render({ open, status }) {
  let reg
  runInNewContext(source, {
    window: { __ModuleLoader__: { load: (r) => { reg = r } } },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    fetch: () => new Promise(() => {}),
    Symbol, Object, console,
  })

  let seen = 0
  const react = {
    useState: (v) => {
      seen += 1
      if (seen === 1) return [open, () => {}]
      if (seen === 2) return [status, () => {}]
      return [typeof v === 'function' ? v() : v, () => {}]
    },
    useEffect: () => {},
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
  }

  const mod = reg.factory((name) => {
    if (name === 'react') return react
    throw new Error(`unexpected require: ${name}`)
  })

  let dict
  let panel
  mod.apply({
    effect: (fn) => fn(),
    // The real copy, so the preview reads like the screen instead of like the keys.
    locale: {
      register: (ns, d) => {
        dict = d
      },
      bind: () => (key) => dict?.zh?.[key] ?? key,
    },
    slots: {
      inject: (name, fn) => fn(),
      register: (options, component) => {
        if (options.name === 'main') panel = component
      },
    },
    sidebarRightTabs: { register: () => () => {} },
    sidebarRight: { openTab: () => {} },
  })

  const lines = []
  const walk = (node, depth) => {
    if (node === null || node === undefined || node === false) return
    if (typeof node === 'string' || typeof node === 'number') {
      const text = String(node).trim()
      if (text) lines.push(`${'  '.repeat(depth)}"${text}"`)
      return
    }
    if (Array.isArray(node)) {
      for (const child of node) walk(child, depth)
      return
    }
    // Function components are invoked, so a drawer shows its contents.
    if (typeof node.type === 'function') {
      walk(node.type(node.props), depth)
      return
    }
    const extra =
      node.type === 'iframe' ? ` src=${node.props.src}`
      : node.type === 'button' && node.props['aria-expanded'] !== undefined ? ` expanded=${node.props['aria-expanded']}`
      : ''
    lines.push(`${'  '.repeat(depth)}<${node.type}${extra}>`)
    walk(node.children, depth + 1)
  }
  walk(panel({}), 0)
  return lines.join('\n')
}

const head = (title) => console.log(`── ${title} ${'─'.repeat(Math.max(0, 64 - title.length))}`)

head('默认：就是终端')
console.log(render({ open: false, status: undefined }))
console.log()
head('点开 ⚙：挂了什么')
console.log(render({ open: true, status: STATUS }))
