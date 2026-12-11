// Fake `ctx.agents` service (contract: lib/native/session.js uses it).
// Records create/resume calls and exposes drivable fake Agent objects.

let seq = 0

function createFakeAgent(id, options = {}) {
  const agent = {
    id,
    session: { id },
    options: { ...(options.agentOptions ?? {}) },
    status: 'idle',
    inbox: [],
    calls: { followup: [], steer: [], inject: [], cancel: [] },
    disposed: false,
    model: {
      selected: [],
      current() {
        return agent.model.selected.at(-1) ?? options.agentOptions ?? undefined
      },
      select(selection) {
        agent.model.selected.push(selection)
      },
    },
    followup(input) {
      agent.calls.followup.push(input)
      agent.inbox.push(input)
      return Promise.resolve()
    },
    steer(input) {
      agent.calls.steer.push(input)
      return Promise.resolve()
    },
    inject(input) {
      agent.calls.inject.push(input)
      return Promise.resolve()
    },
    cancel(cause) {
      agent.calls.cancel.push(cause)
    },
    whenIdle() {
      return Promise.resolve({ status: agent.status })
    },
  }
  return agent
}

export class FakeAgents {
  constructor() {
    this.sessions = new Map()
    this.createCalls = []
    this.resumeCalls = []
  }

  async create(options = {}) {
    const id = options.sessionId ?? `fake-session-${++seq}`
    if (this.sessions.has(id)) throw new Error(`duplicate session: ${id}`)
    this.createCalls.push(structuredCloneSafe(options))
    const agent = createFakeAgent(id, options)
    this.sessions.set(id, agent)
    return {
      agent,
      dispose: async () => {
        agent.disposed = true
        this.sessions.delete(id)
      },
    }
  }

  async resume(options = {}) {
    const id = options.resumeSessionId
    const existing = this.sessions.get(id)
    if (!existing) throw new Error(`unknown session: ${id}`)
    this.resumeCalls.push(structuredCloneSafe(options))
    return {
      agent: existing,
      dispose: async () => {
        existing.disposed = true
        this.sessions.delete(id)
      },
    }
  }

  get(id) {
    return this.sessions.get(id)
  }

  list() {
    return [...this.sessions.values()]
  }

  roots() {
    return [...this.sessions.values()]
  }
}

// Options may contain functions (setup); keep them, clone plain data only.
function structuredCloneSafe(value) {
  try {
    return structuredClone(value)
  } catch {
    const copy = {}
    for (const [key, entry] of Object.entries(value ?? {})) {
      copy[key] = typeof entry === 'function' ? entry : entry
    }
    return copy
  }
}
