// dsh-directwork: Cordis wiring skeleton.
//
// Contract note: INTEGRATION-CONTRACT.md v1 names `lib/index.js` as Lead-owned
// wiring. This R02-F skeleton is the assignment's exception: it wires only the
// dshGo surface and the optional-service registry, and leaves every business
// module (`lib/native/*`, `lib/directwork/*`, `lib/dispatch/*`, `lib/android/*`,
// `lib/longtask/*`, `lib/store.js`) to its owner.
//
// The plugin must load on a plain DSH host too: `dshGo` is the only service the
// UI block requires (it simply never appears without the bridge), and every
// other service is attached opportunistically.

import { createStatusStore, registerUi } from './ui.js'

export const name = 'dsh-directwork'
export const version = '0.1.0'

/**
 * Services later rounds will compose. None is required for the plugin to load:
 * a missing service is attached when (and only when) the host provides it.
 */
export const OPTIONAL_SERVICES = Object.freeze([
  'agents',
  'agentTeams',
  'goals',
  'storageDomain',
  'schedule',
  'llm',
  'worktrees',
])

/** Small registry so the UI can report which optional services are present. */
export function createServiceRegistry() {
  const map = new Map()
  return {
    get: (name) => map.get(name),
    has: (name) => map.has(name),
    set(name, service) {
      if (service === undefined || service === null) return
      map.set(name, service)
    },
    names: () => [...map.keys()].sort(),
  }
}

/**
 * Attach `setup(service)` when `name` becomes available, without making it a
 * hard dependency. Cordis has no optional-inject marker in this DSH version, so
 * this uses the documented `ctx.get(name)` / `internal/service` events instead.
 */
export function attachOptional(ctx, name, setup) {
  let attached = false
  const tryAttach = (service) => {
    if (attached || service === undefined || service === null) return
    attached = true
    setup(service)
  }
  if (typeof ctx.get === 'function') tryAttach(ctx.get(name))
  if (!attached && typeof ctx.on === 'function') {
    ctx.on('internal/service', (serviceName, service) => {
      if (serviceName === name) tryAttach(service)
    })
  }
  return () => { attached = true }
}

export function apply(ctx) {
  const status = createStatusStore()
  const services = createServiceRegistry()

  for (const serviceName of OPTIONAL_SERVICES) {
    attachOptional(ctx, serviceName, (service) => {
      services.set(serviceName, service)
      status.update({ adapters: services.names() })
    })
  }

  // The native surface exists only on dsh-go hosts; write ['dshGo'], never ['dshGo?'].
  ctx.inject(['dshGo'], (ready) => {
    registerUi(ready, { status, services })
  })

  return { status, services }
}
