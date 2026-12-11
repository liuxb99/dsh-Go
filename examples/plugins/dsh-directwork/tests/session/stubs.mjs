/**
 * Shared stubs for the session-orchestrator prototype tests.
 *
 * Every stub is a plain object with recorded calls, so tests assert on
 * behaviour (how many sessions were created, which model was pinned, which
 * team tasks were linked) instead of on implementation details.
 */

import { createSessionOrchestrator } from '../../src/session/orchestrator.mjs'

export function createClock(start = Date.UTC(2026, 0, 1, 0, 0, 0)) {
  let current = start
  return {
    now: () => {
      current += 1000
      return current
    },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle)
  }
}

export function createLog() {
  const entries = []
  const push = (level) => (...args) => entries.push({ level, args })
  return {
    entries,
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    debug: push('debug')
  }
}

export function createAgent(sessionId, { idleOutcome } = {}) {
  const agent = {
    id: `agent-${sessionId}`,
    session: { id: sessionId },
    followups: [],
    disposed: false,
    idleOutcome,
    followup(message) {
      this.followups.push(message)
      return { accepted: true }
    },
    async whenIdle() {
      if (typeof this.idleOutcome === 'function') return this.idleOutcome()
      return this.idleOutcome ?? { status: 'succeeded' }
    },
    async dispose() {
      this.disposed = true
    }
  }
  return agent
}

export function createAgents({ onCreate, resumeCreates = true } = {}) {
  const handles = []
  const creates = []
  const resumeCalls = []
  const stub = {
    handles,
    creates,
    resumeCalls,
    async create(options) {
      creates.push(options)
      const agent = createAgent(options.sessionId)
      if (typeof onCreate === 'function') onCreate(agent, options)
      const agentCtx = { agent, tools: { guard() {} } }
      if (typeof options.setup === 'function') await options.setup(agentCtx, agent)
      const handle = {
        agent,
        async dispose() {
          agent.disposed = true
        }
      }
      handles.push(handle)
      return handle
    },
    get(sessionId) {
      return handles.find((handle) => handle.agent.session.id === sessionId)?.agent
    },
    async resume(options) {
      resumeCalls.push(options)
      const existing = this.get(options.resumeSessionId)
      if (existing) return { agent: existing }
      if (!resumeCreates) return undefined
      const agent = createAgent(options.resumeSessionId)
      handles.push({ agent, dispose: async () => { agent.disposed = true } })
      return { agent }
    }
  }
  return stub
}

export function createAgentPresets() {
  const mounts = []
  return {
    mounts,
    async mount(agentCtx, presetId) {
      mounts.push({ agentCtx, presetId })
    }
  }
}

export function createLlm({ providers = {}, isFree } = {}) {
  return {
    providers,
    async listProviders() {
      return Object.keys(providers)
    },
    async listModels(provider) {
      return providers[provider] ?? []
    },
    ...(typeof isFree === 'function' ? { isFree } : {})
  }
}

export function createDefaultModel(selection = { provider: 'paid-provider', model: 'paid-model' }) {
  const calls = []
  return {
    selection,
    calls,
    currentSelection() {
      calls.push(selection)
      return selection
    }
  }
}

export function createAgentTeams() {
  const members = []
  const tasks = []
  const spawnCalls = []
  const createTaskCalls = []
  let taskSequence = 0
  return {
    members,
    tasks,
    spawnCalls,
    createTaskCalls,
    async spawnTeammate(lead, request) {
      spawnCalls.push(request)
      const member = { name: request.name, status: 'provisioning' }
      members.push(member)
      return { member }
    },
    async createTask(lead, request) {
      createTaskCalls.push(request)
      taskSequence += 1
      const task = {
        id: `task-${taskSequence}`,
        revision: 1,
        status: 'pending',
        ...request
      }
      tasks.push(task)
      return task
    },
    async listTasks() {
      return tasks.map((task) => ({ ...task }))
    },
    async listMembers() {
      return members.map((member) => ({ ...member }))
    }
  }
}

export function createSessions() {
  const records = new Map()
  const checkpoints = new Map()
  const finished = []
  const flushed = []
  return {
    records,
    checkpoints,
    finished,
    flushed,
    async findActive(taskId) {
      return [...records.values()].filter(
        (record) => record.taskId === taskId && !['finished', 'cancelled'].includes(record.state)
      )
    },
    async save(record) {
      // A durable store keeps data, not live Agent/handle references.
      const { agent, handle, ...durable } = record
      void agent
      void handle
      records.set(record.sessionId, durable)
    },
    async flush(session) {
      flushed.push(session?.id ?? session)
    },
    async finish(sessionId, patch = {}) {
      finished.push({ sessionId, patch })
      const record = records.get(sessionId)
      if (record) records.set(sessionId, { ...record, state: 'finished', ...patch })
    },
    async saveCheckpoint(taskId, checkpoint) {
      checkpoints.set(taskId, checkpoint)
    },
    async loadCheckpoint(taskId) {
      return checkpoints.get(taskId)
    }
  }
}

export function createOrchestrator(deps = {}) {
  const {
    agents = createAgents(),
    agentPresets = createAgentPresets(),
    llm = createLlm({ providers: { 'free-provider': ['free-model'] } }),
    agentDefaultModel = createDefaultModel(),
    agentTeams = createAgentTeams(),
    sessions = createSessions(),
    clock = createClock(),
    log = createLog(),
    report,
    newSessionId
  } = deps
  let sequence = 0
  const orchestrator = createSessionOrchestrator({
    agents,
    agentPresets,
    llm,
    agentDefaultModel,
    agentTeams,
    sessions,
    clock,
    log,
    ...(report ? { report } : {}),
    newSessionId: newSessionId ?? (() => `session-${++sequence}`)
  })
  return { orchestrator, agents, agentPresets, llm, agentDefaultModel, agentTeams, sessions, clock, log }
}

export function baseTask(overrides = {}) {
  return {
    id: 'task-1',
    cwd: '/root/workspace/project',
    agentPreset: 'directwork',
    prompt: 'Implement the requested change.',
    modelPolicy: { allow: ['free-provider/free-model'] },
    ...overrides
  }
}
