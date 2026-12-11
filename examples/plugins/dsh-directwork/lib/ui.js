// dsh-directwork: the dsh-go native surface (owned by F per INTEGRATION-CONTRACT).
//
// Everything shown here comes from the status store; nothing is a hard-coded
// demo number. The store is a placeholder until E's storageDomain adapter
// (lib/store.js) is wired in: it is in-memory, single-process, and starts in the
// honest "never connected" state.

export const STRIP_MAX_CHARS = 24
export const PANEL_TITLE_MAX_CHARS = 16

const zhLocale = (locale) => !String(locale ?? 'zh').startsWith('en')

/** Clamp by code points and mark the cut with an ellipsis. */
export function clampText(text, max) {
  const chars = Array.from(String(text ?? ''))
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('')}…`
}

/**
 * In-memory status store. Real state only: defaults mean "not connected yet".
 * `update()` merges a patch and notifies subscribers (the panel/strip feeds).
 */
export function createStatusStore(initial = {}) {
  const state = {
    online: false,
    capacity: 0,
    activeTasks: 0,
    queued: 0,
    lastSyncAt: null,
    lastError: null,
    adapters: [],
    ...initial,
  }
  const listeners = new Set()
  const snapshot = () => ({ ...state, adapters: [...state.adapters] })
  return {
    get: snapshot,
    update(patch = {}) {
      Object.assign(state, patch)
      if (patch.adapters !== undefined) state.adapters = [...patch.adapters]
      const next = snapshot()
      for (const listener of listeners) listener(next)
      return next
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

/** Short composer-strip text (the app caps it at 24 characters). */
export function stripText(state, locale = 'zh') {
  const zh = zhLocale(locale)
  if (!state.online) return zh ? '派工：未连接' : 'Dispatch: offline'
  const active = Number.isFinite(state.activeTasks) ? state.activeTasks : 0
  const capacity = Number.isFinite(state.capacity) ? state.capacity : 0
  return zh ? `派工：${active}/${capacity} 执行中` : `Dispatch: ${active}/${capacity} active`
}

export function stripView(state, locale = 'zh') {
  return {
    text: clampText(stripText(state, locale), STRIP_MAX_CHARS),
    icon: 'team',
    tone: state.online ? 'info' : 'warn',
  }
}

/**
 * Panel view: a v1 component tree with data bindings resolved by the bridge.
 * Queue/status/actions only; no secrets, no unbounded user text.
 */
export function panelView(state, caps = {}) {
  const zh = zhLocale(caps?.locale)
  const adapters = Array.isArray(state.adapters) ? state.adapters : []
  const lastError = state.lastError ? clampText(state.lastError, 120) : null
  const lastSync = state.lastSyncAt ? String(state.lastSyncAt) : null

  return {
    v: 1,
    type: 'stack',
    title: zh ? '远程派工' : 'Remote dispatch',
    children: [
      {
        type: 'metric',
        label: zh ? '连接' : 'Link',
        value: state.online ? (zh ? '在线' : 'online') : (zh ? '未连接' : 'offline'),
        tone: state.online ? 'good' : 'warn',
      },
      {
        type: 'keyValue',
        items: [
          [zh ? '执行中' : 'Active', String(state.activeTasks ?? 0)],
          [zh ? '容量' : 'Capacity', String(state.capacity ?? 0)],
          [zh ? '排队' : 'Queued', String(state.queued ?? 0)],
          [zh ? '上次同步' : 'Last sync', lastSync ?? (zh ? '从未' : 'never')],
        ],
      },
      {
        type: 'list',
        items: adapters.length > 0
          ? adapters.map((name) => ({ title: name, trailing: zh ? '可用' : 'ready', tone: 'good' }))
          : [{ title: zh ? '暂无可用服务' : 'No host services yet', tone: 'muted' }],
      },
      ...(lastError === null ? [] : [{ type: 'callout', text: lastError, tone: 'bad' }]),
      {
        type: 'actions',
        items: [
          { label: zh ? '同步状态' : 'Sync', action: 'sync', icon: 'refresh', style: 'primary' },
          { label: zh ? '刷新面板' : 'Refresh', action: 'open', icon: 'panel' },
        ],
      },
    ],
  }
}

/**
 * Register the native surface on a dshGo service.
 * `services` is the optional-service registry built in lib/index.js.
 */
export function registerUi(ctx, { status, services }) {
  const adapterNames = () => (services ? services.names() : [])

  ctx.dshGo.strip('directwork-status', (scope, emit, caps) => {
    const push = (state) => emit(stripView(state, caps?.locale))
    push(status.get())
    return status.subscribe(push)
  })

  ctx.dshGo.panel('directwork', {
    view: (scope, caps) => panelView(status.get(), caps),
    data: (scope, emit) => {
      const push = (state) => emit(state)
      push(status.get())
      return status.subscribe(push)
    },
    actions: {
      sync: () => {
        // Stub: B's DirectWorkClient (lib/directwork/client.js) is not merged yet.
        status.update({ lastError: null, adapters: adapterNames() })
        return { toast: '尚未接入 DirectWork 客户端', refresh: true }
      },
      open: () => ({ open: 'panel:directwork' }),
    },
  })

  ctx.dshGo.on('directwork-open', () => ({ open: 'panel:directwork' }))
  ctx.dshGo.on('directwork-sync', () => ({
    toast: '尚未接入 DirectWork 客户端',
    refresh: true,
  }))
}
