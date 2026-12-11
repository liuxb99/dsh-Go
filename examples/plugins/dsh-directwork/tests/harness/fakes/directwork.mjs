// Fake DirectWork service implementing the documented client contract
// (register/claim/renew/progress/heartbeat/complete/fail) plus fault injection
// for offline and duplicate-claim tests.
//
// This is a test double, not the production adapter (owned by agent B).

let seq = 0

export class FakeDirectWork {
  constructor({ capacity = 2 } = {}) {
    this.online = true
    this.capacity = capacity
    this.pending = []
    this.tasks = new Map()
    this.claims = []
    this.reports = []
    this.heartbeats = []
    this.registered = false
  }

  enqueue(payload = {}) {
    const task = {
      taskId: `dw-task-${++seq}`,
      dispatchId: payload.dispatchId ?? `dispatch-${seq}`,
      projectId: payload.projectId ?? 'project-1',
      payload,
      status: 'pending',
      leaseId: null,
      leaseExpiresAt: 0,
      progress: [],
      result: null,
      error: null,
    }
    this.pending.push(task)
    this.tasks.set(task.taskId, task)
    return task
  }

  goOffline() {
    this.online = false
  }

  goOnline() {
    this.online = true
  }

  #assertOnline() {
    if (!this.online) {
      const error = new Error('TRANSPORT: DirectWork unreachable')
      error.code = 'TRANSPORT'
      throw error
    }
  }

  async register() {
    this.#assertOnline()
    this.registered = true
    return { ok: true, deviceId: 'fake-phone' }
  }

  async claim({ projectId, agentId, leaseMs = 60000 } = {}) {
    this.#assertOnline()
    if (!this.registered) throw new Error('not registered')
    const task = this.pending.find((entry) => entry.projectId === projectId || projectId == null)
    if (!task) return null
    this.pending.splice(this.pending.indexOf(task), 1)
    task.status = 'claimed'
    task.leaseId = `lease-${++seq}`
    task.leaseExpiresAt = Date.now() + leaseMs
    task.owner = agentId ?? 'fake-agent'
    this.claims.push({ taskId: task.taskId, leaseId: task.leaseId, owner: task.owner })
    return {
      taskId: task.taskId,
      dispatchId: task.dispatchId,
      payload: task.payload,
      leaseId: task.leaseId,
    }
  }

  #assertLease(taskId, leaseId) {
    const task = this.tasks.get(taskId)
    if (!task) throw new Error(`unknown task: ${taskId}`)
    if (task.leaseId !== leaseId) {
      const error = new Error('stale lease')
      error.code = 'STALE_LEASE'
      throw error
    }
    return task
  }

  async renew({ taskId, leaseId, leaseMs = 60000 }) {
    this.#assertOnline()
    const task = this.#assertLease(taskId, leaseId)
    task.leaseExpiresAt = Date.now() + leaseMs
    return { ok: true, expiresAt: task.leaseExpiresAt }
  }

  async progress({ taskId, leaseId, phase, detail }) {
    this.#assertOnline()
    const task = this.#assertLease(taskId, leaseId)
    const report = { taskId, phase, detail, at: Date.now() }
    task.progress.push(report)
    this.reports.push(report)
    return { ok: true }
  }

  async heartbeat({ online = true, capacity, activeTasks = 0 } = {}) {
    this.#assertOnline()
    this.heartbeats.push({ online, capacity: capacity ?? this.capacity, activeTasks, at: Date.now() })
    return { ok: true }
  }

  async complete({ taskId, leaseId, result }) {
    this.#assertOnline()
    const task = this.#assertLease(taskId, leaseId)
    task.status = 'succeeded'
    task.result = result
    task.leaseId = null
    return { ok: true }
  }

  async fail({ taskId, leaseId, error, retryable = false }) {
    this.#assertOnline()
    const task = this.#assertLease(taskId, leaseId)
    task.status = retryable ? 'pending' : 'failed'
    task.error = error
    task.leaseId = null
    if (retryable) this.pending.push(task)
    return { ok: true }
  }
}
