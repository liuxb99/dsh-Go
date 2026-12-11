// Minimal Cordis-like context for tests: no live app, no network, no engine.
// `ctx.inject(deps, cb)` runs the callback only when every requested service
// is present, matching the documented Cordis behaviour used by src/index.mjs.

import { FakeAgents } from './fakes/agents.mjs'
import { FakeAgentTeams } from './fakes/agent-teams.mjs'
import { FakeLlm } from './fakes/llm.mjs'
import { FakeStorageDomain } from './fakes/storage-domain.mjs'
import { FakeDshGo } from './fakes/dsh-go.mjs'
import { FakeDirectWork } from './fakes/directwork.mjs'

export const ALL_SERVICES = [
  'agents',
  'agentTeams',
  'llm',
  'storageDomain',
  'dshGo',
  'directwork',
]

export function createFakes(options = {}) {
  return {
    agents: options.agents ?? new FakeAgents(),
    agentTeams: options.agentTeams ?? new FakeAgentTeams(),
    llm: options.llm ?? new FakeLlm(),
    storageDomain: options.storageDomain ?? new FakeStorageDomain(options.storage),
    dshGo: options.dshGo ?? new FakeDshGo(),
    directwork: options.directwork ?? new FakeDirectWork(options.directwork),
  }
}

/**
 * @param {{ services?: string[], fakes?: object, storage?: object }} options
 *   services: which fake services the context exposes (default: all).
 */
export function createHarness(options = {}) {
  const fakes = createFakes(options.fakes)
  const names = options.services ?? ALL_SERVICES
  const services = new Map()
  for (const name of names) {
    if (!(name in fakes)) throw new Error(`unknown fake service: ${name}`)
    services.set(name, fakes[name])
  }

  const injections = []
  const ctx = {
    services,
    injections,
    get(name) {
      return services.get(name)
    },
    has(name) {
      return services.has(name)
    },
    inject(deps, callback) {
      const list = Array.isArray(deps) ? deps : [deps]
      injections.push({ deps: [...list], ran: list.every((dep) => services.has(dep)) })
      if (list.every((dep) => services.has(dep))) return callback(ctx)
      return undefined
    },
  }
  // Cordis exposes services as ctx properties (ctx.dshGo, ctx.agents, ...).
  for (const [name, service] of services) ctx[name] = service

  return { ctx, fakes, services, injections }
}
