// dsh-directwork: DSH Go plugin entry.
//
// This file is the wiring skeleton owned by agent F. It registers the plugin
// with Cordis and (when the host has the dsh-go bridge) exposes the native
// strip / panel / action surface. Business logic lives in the modules owned by
// the other agents and is attached through the extension points below.
//
// Layout note: this branch follows the R01-F assignment layout (`src/`,
// `tests/`), while docs/INTEGRATION-CONTRACT.md v1 still names `lib/index.js`
// and `test/**`. The Lead should reconcile the two before merging.

import { stripView } from './ui/status-strip.mjs'
import { panelView } from './ui/status-panel.mjs'

export const name = 'dsh-directwork'

export const version = '0.1.0'

// Stable adapter slots. Each owner registers its module here instead of
// importing another owner's module directly.
export const EXTENSION_POINTS = Object.freeze({
  directwork: 'directwork', // B: DirectWork client + protocol
  native: 'native', // A: DSH session / Agent Teams bridge
  dispatch: 'dispatch', // C: orchestrator + claim loop
  android: 'android', // D: online state, heartbeat, recovery
  longtask: 'longtask', // E: checkpoint + continuation
})

const EMPTY_STATUS = Object.freeze({
  online: false,
  activeTasks: 0,
  capacity: 0,
  phase: 'idle',
  lastReport: '',
  adapters: Object.freeze([]),
})

/**
 * Runtime state shared by the plugin modules and the dsh-go surface.
 *
 * Adapters are attached by the owning agents after merge:
 *   runtime.registerAdapter(EXTENSION_POINTS.directwork, client)
 *   runtime.publish({ online: true, capacity: 4 })
 */
export function createRuntime(initialStatus = {}) {
  const adapters = new Map()
  const subscribers = new Set()
  let status = { ...EMPTY_STATUS, ...initialStatus, adapters: [] }

  const snapshot = () => ({
    ...status,
    adapters: [...adapters.keys()].sort(),
  })

  return {
    registerAdapter(kind, adapter) {
      if (!Object.hasOwn(EXTENSION_POINTS, kind)) {
        throw new TypeError(`unknown extension point: ${String(kind)}`)
      }
      if (adapter == null) throw new TypeError(`adapter for ${kind} is required`)
      adapters.set(kind, adapter)
      status = { ...status }
      for (const fn of subscribers) fn(snapshot())
      return () => {
        if (adapters.get(kind) === adapter) adapters.delete(kind)
      }
    },
    getAdapter(kind) {
      return adapters.get(kind)
    },
    status: snapshot,
    publish(patch = {}) {
      status = { ...status, ...patch }
      const next = snapshot()
      for (const fn of subscribers) fn(next)
      return next
    },
    subscribe(fn) {
      subscribers.add(fn)
      return () => subscribers.delete(fn)
    },
  }
}

/**
 * Register the declarative dsh-go surface on a bridge instance
 * (`ctx.dshGo`). Exported separately so the test harness can drive it with a
 * fake bridge without a Cordis context.
 *
 * TODO(F): once C's queue exposes durable counters, feed them through
 * `runtime.publish()` instead of the placeholder status.
 */
export function registerDshGoSurface(dshGo, runtime) {
  if (dshGo == null) return () => {}

  const disposers = []

  disposers.push(
    dshGo.strip('dispatch-status', (scope, emit, caps) => {
      const render = () => emit(stripView(runtime.status(), caps?.locale))
      render()
      return runtime.subscribe(render)
    }),
  )

  disposers.push(
    dshGo.panel('dispatch', {
      view: (scope, caps) => panelView(runtime.status(), caps),
      data: (scope, emit, caps) => {
        emit(runtime.status())
        return runtime.subscribe((next) => emit(next))
      },
      actions: {
        refresh: () => ({ refresh: true }),
      },
    }),
  )

  disposers.push(
    dshGo.on('open-dispatch', () => ({ open: 'panel:dispatch' })),
  )

  return () => {
    for (const dispose of disposers) dispose?.()
  }
}

/**
 * Cordis entry point. Runs on every DSH host; the dsh-go surface is only
 * registered when the bridge service exists, so plain DSH hosts load the
 * plugin without errors.
 */
export function apply(ctx) {
  const runtime = createRuntime()

  // TODO(A/B/C/D/E): each owner attaches its adapter from its own module:
  //   runtime.registerAdapter(EXTENSION_POINTS.directwork, new DirectWorkClient(...))
  // Never import another owner's module here.

  ctx.inject(['dshGo'], (ctx) => {
    registerDshGoSurface(ctx.dshGo, runtime)
  })

  return runtime
}
