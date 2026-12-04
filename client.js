// dsh-termcp browser half.
//
// THREE SURFACES, ONE TERMINAL:
//
//   main                      the centre panel, selected from the rail icon
//   sidebar.right.pane.tab    the same terminal in the right column, beside the work
//   settings.plugins.tab      configuration: address, and which entries exist
//
// WRITTEN FOR SOMEONE WHO HAS NEVER HEARD OF termcp. The terminal panel is the
// terminal: no address to understand, no counters to interpret. Everything a person
// could be asked to decide lives in Settings, where a person looks when something is
// wrong — and the default needs no decision at all, because the address is whatever
// the server half actually connected to.
window.__ModuleLoader__.load({
  id: 'dsh-termcp',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    let react = require('react')

    const NS = 'termcp'
    /** One id, shared by the rail icon, the main panel, and the header action. */
    const PANEL_ID = 'termcp'
    /** The right-column tab type: one id for the type, its body and its chip. */
    const TAB_ID = 'termcp-console'
    const TAB_KIND = TAB_ID

    const zh = {
      panel: 'Termcp',
      tab: 'Termcp',
      section: 'Termcp 终端',
      address: '终端地址',
      addressHint: '留空就跟随服务端配置的 daemon 地址。只有反代或容器端口需要改。',
      apply: '应用',
      reset: '恢复默认',
      open: '新标签页',
      entries: '入口',
      entryMain: '侧栏图标（主面板打开）',
      entrySide: '对话头部按钮（在旁边打开）',
      reload: '重新加载',
      refresh: '刷新',
      down: '未连接',
      notMounted: '未挂载',
      wiring: '挂载',
      noScenes: '还没有 ext 声明 dsh 挂载。',
      noPlugins: '无插件',
      hooks: '钩子',
      session: '会话',
      unset: '未指定',
      settingsHint: '地址和入口开关在 设置 → 插件 → Termcp。',
      tools: '个工具',
      starting: '启动中',
      bridgeFailed: '桥失败',
      bridgeOff: '桥已关（插件只挂行为，工具不暴露）',
    }
    const en = {
      panel: 'Termcp',
      tab: 'Termcp',
      section: 'Termcp terminal',
      address: 'Terminal address',
      addressHint: 'Leave empty to follow the daemon address the server is configured with. Only a proxy or a container port needs changing.',
      apply: 'Apply',
      reset: 'Reset',
      open: 'Open in tab',
      entries: 'Entries',
      entryMain: 'Sidebar icon (main panel)',
      entrySide: 'Session header button (open beside)',
      reload: 'Reload',
      refresh: 'Refresh',
      down: 'offline',
      notMounted: 'not mounted',
      wiring: 'Wiring',
      noScenes: 'No extension declares dsh mounts yet.',
      noPlugins: 'no plugins',
      hooks: 'hooks',
      session: 'session',
      unset: 'unset',
      settingsHint: 'Address and entry switches live in Settings → Plugins → Termcp.',
      tools: 'tools',
      starting: 'starting',
      bridgeFailed: 'bridge failed',
      bridgeOff: 'bridge off (plugins mount for behaviour only)',
    }

    const DEFAULT_URL = 'http://127.0.0.1:18765/'
    const URL_KEY = 'dsh-termcp.console.url'
    const ENTRY_KEY = (which) => `dsh-termcp.entry.${which}`
    const STATUS_PATH = '/dsh-termcp/status'

    /** Two shared styles: muted prose, and the small bordered button both places use. */
    const MUTED = { fontSize: 12, opacity: 0.55, margin: 0 }
    const CHIP = {
      fontSize: 12, padding: '4px 10px', borderRadius: 6, cursor: 'pointer',
      border: '0.5px solid var(--dsw-alias-border-l3)',
      background: 'transparent', color: 'inherit',
    }

    const store = {
      get(key) {
        try {
          return localStorage.getItem(key)
        } catch {
          return null
        }
      },
      set(key, value) {
        try {
          if (value === null) localStorage.removeItem(key)
          else localStorage.setItem(key, value)
        } catch {}
      },
    }

    /** The operator's address override, or null when they have never set one. */
    const readOverride = () => store.get(URL_KEY) || null

    /**
     * Which entries exist. ABSENT MEANS ON, so a fresh install has both and no stored
     * value is ever the thing that turns a surface off — only an explicit choice is.
     */
    const readEntry = (which) => store.get(ENTRY_KEY(which)) !== '0'

    /** Entry toggles, shared by the settings card (which writes) and apply() (which obeys). */
    const listeners = new Set()
    const entries = { main: readEntry('main'), side: readEntry('side') }
    function setEntry(which, on) {
      entries[which] = on
      store.set(ENTRY_KEY(which), on ? null : '0')
      for (const fn of listeners) fn()
    }

    /**
     * The sidebar rail icon: a terminal glyph, drawn at whatever size the rail asks for
     * and inheriting its colour so the active state is the rail's business, not ours.
     *
     * @param {{ size?: number, active?: boolean }} props supplied by the global panel row
     */
    function Icon({ size = 18 } = {}) {
      const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' }
      return react.createElement(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': 'true' },
        react.createElement('rect', { key: 'frame', x: 3, y: 4.5, width: 18, height: 15, rx: 2.5, ...stroke }),
        react.createElement('path', { key: 'chevron', d: 'M7.5 9.75 10.5 12l-3 2.25', ...stroke }),
        react.createElement('path', { key: 'prompt', d: 'M13 14.25h3.5', ...stroke }),
      )
    }

    /** A gear: two paths, so it reads as a control rather than a decoration. */
    function Gear({ size = 14 } = {}) {
      const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' }
      return react.createElement(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': 'true' },
        react.createElement('circle', { key: 'c', cx: 12, cy: 12, r: 3.2, ...stroke }),
        react.createElement('path', {
          key: 'p',
          d: 'M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2v.2a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.6 1.7 1.7 0 0 0-1.9.4l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0-1.2-2.9H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.6-1.1 1.7 1.7 0 0 0-.4-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
          ...stroke,
        }),
      )
    }

    /**
     * The terminal frame, and the wiring drawer behind its gear.
     *
     * THE DRAWER IS NOT SETTINGS. It answers the one question a person asks while
     * staring at a terminal that is showing the wrong thing: WHICH EXTENSION PUT WHAT
     * INTO MY HARNESS. Every row is an ext, the plugins it asked dsh to mount, and the
     * hooks each of those registered — read from cordis's own effect ledger, not counted
     * alongside it, so it cannot disagree with what is actually loaded.
     *
     * The address and the entry switches are general configuration: they live in
     * Settings, where a person configures things, and the drawer only says so.
     *
     * @param {() => string} url resolved lazily, so a settings change wins
     * @param {{ minHeight?: number }} [options]
     */
    function Terminal(t, url, { minHeight = 420 } = {}) {
      return function TermcpTerminal() {
        const [open, setOpen] = react.useState(false)
        const [status, setStatus] = react.useState()
        const [nonce, setNonce] = react.useState(0)

        // Read when the drawer opens, not on mount: the terminal is the product, and
        // this is a diagnostic someone asks for. `nonce` re-runs it on refresh.
        react.useEffect(() => {
          if (!open) return undefined
          let live = true
          fetch(STATUS_PATH, { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
            .then((v) => live && setStatus(v ?? null))
            .catch(() => live && setStatus(null))
          return () => {
            live = false
          }
        }, [open, nonce])

        return react.createElement(
          'div',
          { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight } },
          react.createElement(
            'div',
            { style: { display: 'flex', justifyContent: 'flex-end', gap: 4, padding: '2px 4px 2px 0' } },
            react.createElement(
              'button',
              {
                type: 'button', onClick: () => setOpen((v) => !v),
                'aria-label': t('wiring'), 'aria-expanded': open, title: t('wiring'),
                style: {
                  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                  width: 24, height: 24, padding: 0, borderRadius: 6, cursor: 'pointer',
                  color: 'inherit', opacity: open ? 1 : 0.45,
                  border: 'none', background: 'transparent',
                },
              },
              react.createElement(Gear, null),
            ),
          ),
          !open
            ? null
            : react.createElement(
                'div',
                {
                  style: {
                    display: 'grid', gap: 8, padding: '10px 12px',
                    borderBottom: '0.5px solid var(--dsw-alias-border-l3)',
                  },
                },
                react.createElement(Wiring, { t, status, onRefresh: () => setNonce((n) => n + 1) }),
                react.createElement('p', { style: { fontSize: 11, opacity: 0.5, margin: 0 } }, t('settingsHint')),
              ),
          react.createElement('iframe', {
            key: nonce,
            src: url(),
            title: 'termcp',
            style: { flex: '1 1 auto', width: '100%', minHeight, background: '#fff', border: 'none', display: 'block' },
          }),
        )
      }
    }

    /**
     * One row per ext: the plugins it asked for, and the hooks each of those registered.
     *
     * The two lists come from different places on purpose. `scenes` is what the config
     * DECLARED; `mounted` is what cordis actually holds. A plugin in the first and not
     * the second failed to import — showing only one list would hide exactly the case
     * worth looking at.
     */
    function Wiring({ t, status, onRefresh }) {
      if (status === undefined) return react.createElement('p', { style: MUTED }, '…')
      if (status === null) return react.createElement('p', { style: MUTED }, t('down'))

      const scenes = status.scenes ?? []
      const bridge = status.bridge
      // THE BRIDGE ROW COMES FIRST, because it is the one that says whether any of the
      // rest is reachable: a healthy mount list next to a bridge that failed is exactly
      // the state this drawer exists to make visible.
      const bridgeRow =
        bridge === undefined
          ? null
          : react.createElement(
              'div',
              {
                key: '/bridge',
                style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap', paddingBottom: 4 },
              },
              react.createElement('span', { style: { fontSize: 12, fontWeight: 500 } }, bridge.name ?? 'dsh-bridge'),
              react.createElement(
                'span',
                { style: { fontSize: 11, opacity: bridge.state === 'failed' ? 1 : 0.55, color: bridge.state === 'failed' ? '#c0392b' : 'inherit' } },
                bridge.state === 'mounted'
                  ? `${bridge.mode} · ${bridge.tools} ${t('tools')}`
                  : bridge.state === 'failed'
                    ? `${t('bridgeFailed')}: ${bridge.error ?? ''}`
                    : bridge.state === 'off'
                      ? t('bridgeOff')
                      : t('starting'),
              ),
            )

      if (scenes.length === 0) {
        return react.createElement('div', { style: { display: 'grid', gap: 6 } }, bridgeRow, react.createElement('p', { style: MUTED }, t('noScenes')))
      }

      const hooks = new Map((status.mounted ?? []).map((m) => [m.name, m.effects ?? []]))
      const rows = []
      for (const scene of scenes) {
        rows.push(
          react.createElement(
            'div',
            { key: scene.ext, style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' } },
            react.createElement('span', { style: { fontSize: 13, fontWeight: 500 } }, scene.ext),
            react.createElement('span', { style: { fontSize: 11, opacity: 0.5 } }, `${t('session')} ${scene.session ?? t('unset')}`),
          ),
        )
        if (scene.plugins.length === 0) {
          rows.push(react.createElement('span', { key: `${scene.ext}/none`, style: { fontSize: 12, opacity: 0.4, paddingLeft: 10 } }, t('noPlugins')))
        }
        for (const name of scene.plugins) {
          const own = hooks.get(name)
          rows.push(
            react.createElement(
              'div',
              { key: `${scene.ext}/${name}`, style: { display: 'flex', gap: 8, alignItems: 'baseline', paddingLeft: 10, flexWrap: 'wrap' } },
              react.createElement('span', { style: { fontSize: 12, fontFamily: 'ui-monospace, monospace' } }, name),
              react.createElement(
                'span',
                { style: { fontSize: 11, opacity: own === undefined ? 0.4 : 0.55 } },
                // A plugin the config asked for that cordis never mounted is a different
                // failure from a daemon that is down, and says so.
                own === undefined
                  ? t('notMounted')
                  : `${t('hooks')} ${own.length}${own.length ? ` · ${own.join(', ')}` : ''}`,
              ),
            ),
          )
        }
      }

      return react.createElement(
        'div',
        { style: { display: 'grid', gap: 6 } },
        bridgeRow,
        ...rows,
        react.createElement(
          'div',
          { style: { display: 'flex', justifyContent: 'flex-end' } },
          react.createElement('button', { style: CHIP, onClick: onRefresh }, t('refresh')),
        ),
      )
    }

    /**
     * The conversation header's termcp button: opens the terminal in the right column.
     *
     * THIS IS THE ENTRY POINT, not a control inside the terminal. A person working in a
     * session wants the terminal BESIDE what they are doing; making them switch to the
     * main panel first and then ask for a side column is the wrong way round.
     *
     * @param {{ open?: () => void }} props supplied by the slot owner
     */
    function HeaderAction(t) {
      return function TermcpHeaderAction({ open } = {}) {
        return react.createElement(
          'button',
          {
            type: 'button',
            onClick: () => open?.(),
            title: t('panel'),
            'aria-label': t('panel'),
            style: {
              display: 'inline-flex', alignItems: 'center', gap: 5, height: 26, padding: '0 8px',
              borderRadius: 6, cursor: 'pointer', color: 'inherit',
              border: '0.5px solid var(--dsw-alias-border-l3)', background: 'transparent',
            },
          },
          react.createElement(Icon, { size: 14 }),
          react.createElement('span', { style: { fontSize: 12 } }, t('panel')),
        )
      }
    }

    /** The right column's chip. */
    function TabTitle(t) {
      return function TermcpTabTitle() {
        return react.createElement('span', { style: { fontSize: 12 } }, t('panel'))
      }
    }

    /**
     * Settings → Plugins → Termcp.
     *
     * EVERYTHING A PERSON CAN BE ASKED lives here, including the two entry toggles,
     * because a surface that cannot be turned off is a surface a bundle's user has to
     * live with. The address field is deliberately last in importance: it is blank on a
     * working install, and blank means "whatever the server connected to".
     *
     * @param {{ read: () => any, commit: (url: string | null) => void, reload: () => void,
     *           setEntry: (which: string, on: boolean) => void }} api
     */
    function SettingsCard(t, api) {
      return function TermcpSettings() {
        const [draft, setDraft] = react.useState(() => readOverride() ?? '')
        const [, bump] = react.useState(0)
        const [status, setStatus] = react.useState()

        // Re-read the toggles whenever they change, wherever the change came from.
        react.useEffect(() => {
          const fn = () => bump((n) => n + 1)
          listeners.add(fn)
          return () => listeners.delete(fn)
        }, [])

        react.useEffect(() => {
          let live = true
          fetch(STATUS_PATH, { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
            .then((v) => {
              if (live) setStatus(v)
            })
            .catch(() => {
              if (live) setStatus(null)
            })
          return () => {
            live = false
          }
        }, [])

        const commit = () => {
          const next = draft.trim()
          api.commit(next || null)
          api.reload()
        }

        const line = { fontSize: 12, opacity: 0.6, margin: 0 }
        const box = {
          fontSize: 12, padding: '4px 8px', borderRadius: 6, minWidth: 0,
          border: '0.5px solid var(--dsw-alias-border-l3)',
          background: 'transparent', color: 'inherit',
        }
        const chip = { ...box, cursor: 'pointer', whiteSpace: 'nowrap' }

        const reported = status ? `http://${status.connection.host}:${status.connection.port}/` : undefined
        const state =
          status === undefined ? '…'
            : status === null ? t('down')
            : `${status.connection.connected ? t('live') : t('down')} · ${status.connection.host}:${status.connection.port}`

        return react.createElement(
          'div',
          { style: { display: 'grid', gap: 14, padding: '4px 0', maxWidth: 720 } },

          react.createElement(
            'div',
            { style: { display: 'grid', gap: 6 } },
            react.createElement('span', { style: { fontSize: 13, fontWeight: 500 } }, t('address')),
            react.createElement(
              'div',
              { style: { display: 'flex', gap: 8, alignItems: 'center' } },
              react.createElement('input', {
                value: draft, spellCheck: false, placeholder: reported ?? DEFAULT_URL,
                'aria-label': t('address'),
                style: { ...box, flex: '1 1 auto' },
                onChange: (e) => setDraft(e.target.value),
                onKeyDown: (e) => {
                  if (e.key === 'Enter') commit()
                },
              }),
              react.createElement('button', { style: chip, onClick: commit }, t('apply')),
              react.createElement(
                'button',
                {
                  style: chip,
                  onClick: () => {
                    setDraft('')
                    api.commit(null)
                    api.reload()
                  },
                },
                t('reset'),
              ),
              react.createElement('a', { style: chip, href: draft.trim() || reported || DEFAULT_URL, target: '_blank', rel: 'noreferrer' }, t('open')),
            ),
            react.createElement('p', { style: line }, t('addressHint')),
          ),

          react.createElement(
            'div',
            { style: { display: 'grid', gap: 6 } },
            react.createElement('span', { style: { fontSize: 13, fontWeight: 500 } }, t('entries')),
            react.createElement(Toggle, {
              label: t('entryMain'), on: entries.main,
              onChange: (on) => api.setEntry('main', on),
            }),
            react.createElement(Toggle, {
              label: t('entrySide'), on: entries.side,
              onChange: (on) => api.setEntry('side', on),
            }),
          ),

          react.createElement(
            'div',
            { style: { display: 'grid', gap: 4 } },
            react.createElement('span', { style: { fontSize: 13, fontWeight: 500 } }, t('status')),
            react.createElement('p', { style: { ...line, opacity: 0.75 } }, state),
          ),
        )
      }
    }

    /** One labelled switch. A checkbox, because a beginner's browser has one. */
    function Toggle({ label, on, onChange }) {
      return react.createElement(
        'label',
        { style: { display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, cursor: 'pointer' } },
        react.createElement('input', {
          type: 'checkbox', checked: on === true,
          onChange: (e) => onChange(e.target.checked),
          style: { margin: 0 },
        }),
        react.createElement('span', null, label),
      )
    }

    exports.NS = NS
    exports.inject = ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight']
    exports.apply = function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-termcp: dictionaries')
      const t = ctx.locale.bind(NS)

      /** The address every surface resolves through, so none of them can disagree. */
      const url = () =>
        readOverride() ??
        (status === null
          ? DEFAULT_URL
          : status === undefined
            ? DEFAULT_URL
            : `http://${status.connection.host}:${status.connection.port}/`)
      let status

      // The server half's own report: the default address and the status line both
      // read it. A headless boot serves no route, so a failure is a normal answer.
      const reload = () => {
        fetch(STATUS_PATH, { cache: 'no-store' })
          .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
          .then((v) => {
            status = v
          })
          .catch(() => {
            status = null
          })
      }
      reload()

      const commit = (next) => store.set(URL_KEY, next)

      /**
       * Open the console in the right column. `openTab` throws when no right column is
       * bound to a session yet — a state a click can land in — so it is caught rather
       * than shown.
       */
      const openBeside = () => {
        try {
          ctx.sidebarRight.openTab(TAB_KIND, { revealIfOpened: true })
        } catch {}
      }

      // ── the right column: one tab type, three registrations ───────────────────
      // A type is `{id, kind, priority, title}`; the body and the chip are keyed by its
      // `id`, and `kind` is what `openTab` names. This type stays registered whatever
      // the entries say: a tab already open must not become a "nothing can view this"
      // pane because a toggle elsewhere was flipped.
      ctx.effect(
        () =>
          ctx.sidebarRightTabs.register({
            id: TAB_ID,
            kind: TAB_KIND,
            priority: 'builtin',
            title: () => t('panel'),
          }),
        'dsh-termcp: right tab type',
      )
      ctx.effect(
        () =>
          ctx.slots.inject('sidebar.right.pane.tab', () =>
            // No floor: the column's height is the layout's business, and a pane shorter
            // than the centre panel is normal rather than broken.
            ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID, locale: NS }, Terminal(t, url, { minHeight: 0 })),
          ),
        'dsh-termcp: right tab body',
      )
      ctx.effect(
        () =>
          ctx.slots.inject('sidebar.right.pane.tab.title', () =>
            ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID, locale: NS }, TabTitle(t)),
          ),
        'dsh-termcp: right tab title',
      )

      // ── the two entries, each commanded by a switch ───────────────────────────
      // A disabled entry is DISPOSED, not hidden: a rail icon that still takes a click
      // is not off, and the layout's own prune returns an active panel to Conversation
      // when its `main` entry disappears.
      let disposeMain
      let disposeSide
      const syncEntries = () => {
        disposeMain?.()
        disposeSide?.()
        disposeMain = undefined
        disposeSide = undefined

        if (entries.main) {
          disposeMain = ctx.effect(() => {
            const disposeRail = ctx.slots.inject('sidebar.panellist', () =>
              ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 40, label: () => t('panel') }, Icon),
            )
            const disposePanel = ctx.slots.inject('main', () =>
              ctx.slots.register({ name: 'main', key: PANEL_ID }, Terminal(t, url)),
            )
            return () => {
              disposeRail?.()
              disposePanel?.()
            }
          }, 'dsh-termcp: main entry')
        }

        if (entries.side) {
          disposeSide = ctx.effect(
            () =>
              ctx.slots.inject('conversation.session.header.utilities', () =>
                ctx.slots.register(
                  {
                    name: 'conversation.session.header.utilities',
                    id: PANEL_ID,
                    order: 20,
                    locale: NS,
                    inject: () => ({ open: openBeside }),
                  },
                  HeaderAction(t),
                ),
              ),
            'dsh-termcp: side entry',
          )
        }
      }
      syncEntries()
      listeners.add(syncEntries)

      // ── the settings card ─────────────────────────────────────────────────────
      ctx.effect(
        () =>
          ctx.slots.inject('settings.plugins.tab', () =>
            ctx.slots.register(
              { name: 'settings.plugins.tab', id: PANEL_ID, order: 30, label: () => t('tab') },
              SettingsCard(t, {
                commit,
                reload,
                setEntry: (which, on) => {
                  setEntry(which, on)
                },
              }),
            ),
          ),
        'dsh-termcp: settings card',
      )
    }
    return module.exports
  },
})
