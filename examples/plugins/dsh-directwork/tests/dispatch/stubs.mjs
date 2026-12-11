/**
 * Shared doubles for the dispatch orchestrator/queue tests.
 *
 * Everything here is a TEST DOUBLE: there is no real DirectWork node and no
 * real DSH session in this worktree. Each double records its calls so tests
 * assert on behaviour, not on implementation details.
 */

export function createMemoryStore(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    data,
    async get(key) {
      return data.has(key) ? structuredClone(data.get(key)) : undefined
    },
    async set(key, value) {
      data.set(key, structuredClone(value))
    },
    async update(key, fn) {
      const next = fn(await this.get(key))
      await this.set(key, next)
      return next
    },
    async list(prefix = '') {
      return [...data.keys()].filter((key) => key.startsWith(prefix))
    }
  }
}

/** DirectWorkClient port double (B's client shape). */
export function createRecordingClient({ claims = [] } = {}) {
  const calls = { claim: [], renew: [], progress: [], complete: [], fail: [], heartbeat: [] }
  let index = 0
  return {
    calls,
    async claim(options) {
      calls.claim.push(options ?? {})
      const next = claims[index++]
      return next ? structuredClone(next) : null
    },
    async renew(options) {
      calls.renew.push(options)
      return { ok: true }
    },
    async progress(options) {
      calls.progress.push(options)
      return { ok: true }
    },
    async complete(options) {
      calls.complete.push(options)
      return { ok: true }
    },
    async fail(options) {
      calls.fail.push(options)
      return { ok: true }
    },
    async heartbeat(options) {
      calls.heartbeat.push(options)
      return { ok: true }
    }
  }
}

/**
 * A's lib/native/session.js interface double:
 *   openWorkSession({ cwd, preset, model, resumeSessionId }) -> { sessionId, agent }
 *   driveToIdle(agent, { signal, timeoutMs }) -> outcome
 */
export function createRecordingSessionFactory({ result, onDrive } = {}) {
  const opens = []
  const drives = []
  const disposals = []
  const defaultResult = result ?? { status: 'succeeded', summary: 'done' }

  return {
    opens,
    drives,
    disposals,
    async openWorkSession(options) {
      opens.push(options)
      const sessionId = `session-${opens.length}`
      const agent = {
        id: `agent-${opens.length}`,
        session: { id: sessionId },
        followups: [],
        followup(message) {
          this.followups.push(message)
          return { accepted: true }
        },
        async whenIdle() {
          return defaultResult
        },
        async dispose() {
          disposals.push(sessionId)
        }
      }
      return {
        sessionId,
        agent,
        handle: {
          async dispose() {
            disposals.push(sessionId)
          }
        }
      }
    },
    async driveToIdle(agent, options) {
      drives.push({ agent, options })
      if (typeof onDrive === 'function') return onDrive(agent, options)
      return defaultResult
    }
  }
}

/** A claim() source backed by an array; null once exhausted. */
export function createScriptedClaimSource(tasks) {
  const remaining = [...tasks]
  return async () => remaining.shift() ?? null
}

export function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export async function waitFor(predicate, { timeoutMs = 2000, intervalMs = 5 } = {}) {
  const started = Date.now()
  while (!(await predicate())) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}
