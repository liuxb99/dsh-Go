// Worker identity, heartbeat, lease, dispatch dedup and bounded report store
// for dsh-directwork. Pure in-memory reference model: the production version
// persists the same records through the DSH storageDomain (single writer per
// key), never by deleting rows.

export const WORKER_STATES = Object.freeze(['offline', 'online', 'idle', 'busy'])

const TRANSITIONS = Object.freeze({
  offline: Object.freeze(['online']),
  online: Object.freeze(['idle', 'offline']),
  idle: Object.freeze(['busy', 'offline']),
  busy: Object.freeze(['idle', 'offline']),
})

export class RegistryError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'RegistryError'
    this.code = code
    this.details = details
  }
}

export function canTransition(from, to) {
  return Boolean(TRANSITIONS[from] && TRANSITIONS[from].includes(to))
}

export function transition(from, to) {
  if (!canTransition(from, to)) throw new RegistryError('invalid_transition', `worker state cannot go ${from} -> ${to}`)
  return to
}

export const MAX_REPORTS_PER_SCOPE = 5

export class WorkerRegistry {
  constructor({ maxReportsPerScope = MAX_REPORTS_PER_SCOPE, now = () => Date.now() } = {}) {
    this.maxReportsPerScope = maxReportsPerScope
    this.now = now
    this.devices = new Map()   // deviceId -> one latest heartbeat row
    this.leases = new Map()    // taskId -> lease record (never deleted)
    this.dedup = new Map()     // dispatchId -> dispatch record (never deleted)
    this.reports = new Map()   // `${scope}:${scopeId}` -> [{round, report, updatedAt}]
  }

  // One row per device; every call replaces the previous row.
  heartbeat({ deviceId, state = 'online', online = true, capacity = 4, activeTasks = 0 }) {
    if (!WORKER_STATES.includes(state)) throw new RegistryError('invalid_state', `unknown worker state ${state}`)
    const row = {
      device_id: String(deviceId),
      state,
      online: Boolean(online),
      capacity: Math.max(0, Math.floor(capacity)),
      active_tasks: Math.max(0, Math.floor(activeTasks)),
      updated_at: new Date(this.now()).toISOString(),
    }
    this.devices.set(row.device_id, row)
    return row
  }

  device(deviceId) {
    return this.devices.get(String(deviceId)) ?? null
  }

  // Lease: acquired, renewed, released. A released or expired lease stays in
  // the table as history; it is never deleted.
  acquireLease(taskId, { holder, ttlMs = 60000 } = {}) {
    const key = String(taskId)
    const existing = this.leases.get(key)
    if (existing && existing.state === 'active' && Date.parse(existing.expires_at) > this.now() && existing.holder !== holder) {
      throw new RegistryError('lease_held', `lease for ${key} is held by ${existing.holder}`, { holder: existing.holder })
    }
    const lease = {
      task_id: key,
      holder: String(holder),
      state: 'active',
      acquired_at: new Date(this.now()).toISOString(),
      expires_at: new Date(this.now() + ttlMs).toISOString(),
      released_at: null,
      renewals: existing?.renewals ?? 0,
    }
    this.leases.set(key, lease)
    return lease
  }

  renewLease(taskId, { holder, ttlMs = 60000 } = {}) {
    const lease = this.leases.get(String(taskId))
    if (!lease) throw new RegistryError('lease_missing', 'lease does not exist')
    if (lease.state !== 'active' || lease.holder !== holder) throw new RegistryError('lease_not_owned', 'lease is not owned by this holder')
    lease.expires_at = new Date(this.now() + ttlMs).toISOString()
    lease.renewals += 1
    return lease
  }

  releaseLease(taskId, { holder, reason = 'completed' } = {}) {
    const lease = this.leases.get(String(taskId))
    if (!lease) throw new RegistryError('lease_missing', 'lease does not exist')
    if (lease.holder !== holder) throw new RegistryError('lease_not_owned', 'lease is not owned by this holder')
    lease.state = 'released'
    lease.released_at = new Date(this.now()).toISOString()
    lease.release_reason = reason
    return lease
  }

  leaseStatus(taskId) {
    const lease = this.leases.get(String(taskId))
    if (!lease) return { state: 'missing', lease: null }
    if (lease.state === 'released') return { state: 'released', lease }
    if (Date.parse(lease.expires_at) <= this.now()) return { state: 'expired', lease }
    return { state: 'active', lease }
  }

  // Dispatch dedup: the first binding wins; identical content is a replay,
  // different content is a conflict. Records are never deleted.
  markDispatch(dispatchId, { payloadSha256, workId = null } = {}) {
    const key = String(dispatchId)
    const existing = this.dedup.get(key)
    if (existing) {
      if (existing.payload_sha256 !== payloadSha256) return { status: 'conflict', record: existing }
      if (workId && !existing.work_id) existing.work_id = workId
      return { status: 'duplicate', record: existing }
    }
    const record = {
      dispatch_id: key,
      payload_sha256: payloadSha256,
      work_id: workId,
      first_seen_at: new Date(this.now()).toISOString(),
    }
    this.dedup.set(key, record)
    return { status: 'new', record }
  }

  // Bounded report store: same round overwrites; at most maxReportsPerScope
  // rounds are kept per agent and per project.
  recordReport({ scope, scopeId, round, report }) {
    if (scope !== 'agent' && scope !== 'project') throw new RegistryError('invalid_scope', 'scope must be agent or project')
    const key = `${scope}:${scopeId}`
    const list = this.reports.get(key) ?? []
    const index = list.findIndex((entry) => entry.round === round)
    const entry = { round, report, updatedAt: new Date(this.now()).toISOString() }
    if (index >= 0) list[index] = entry
    else {
      list.push(entry)
      while (list.length > this.maxReportsPerScope) list.shift()
    }
    this.reports.set(key, list)
    return list
  }

  reportsFor(scope, scopeId) {
    return [...(this.reports.get(`${scope}:${scopeId}`) ?? [])]
  }
}
