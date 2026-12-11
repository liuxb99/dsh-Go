/**
 * In-process DirectWork claim loop for dsh-directwork.
 *
 * Ownership: `lib/dispatch/queue.js` in docs/INTEGRATION-CONTRACT.md. This
 * repository keeps the `src/` layout, so the module lives at
 * `src/dispatch/queue.mjs` (same mapping as `src/session/orchestrator.mjs`).
 *
 * Responsibilities:
 *   - pull tasks with an injected `claim()` function (never imports a client);
 *   - deduplicate by dispatch id, durably if a Store is injected:
 *     first binding wins, an identical replay is skipped, a changed payload is
 *     a conflict and is never executed;
 *   - run at most `concurrency` handlers at a time;
 *   - stop gracefully: no new claims, in-flight handlers drain, an optional
 *     AbortSignal interrupts the running work.
 *
 * Pure JavaScript, dependency-injected. No DSH package, no DirectWork client.
 */

import { createHash } from 'node:crypto'

const noopLog = { info() {}, warn() {}, error() {}, debug() {} }

/** Same dispatch id with different content: never retried, never overwritten. */
export class DispatchConflict extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'DispatchConflict'
    this.code = 'DISPATCH_CONFLICT'
    Object.assign(this, details)
  }
}

/** The dispatch id of a claimed task, in every shape the queue may receive. */
export function dispatchIdOf(task) {
  return task?.dispatchId ?? task?.dispatch_id ?? task?.dispatch?.id ?? null
}

export function taskIdOf(task) {
  return task?.taskId ?? task?.task_id ?? task?.work_id ?? task?.workId ?? null
}

/** Deterministic JSON so the same payload always hashes the same way. */
export function stableStringify(value) {
  if (value === undefined) return 'undefined'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

export function payloadDigest(payload) {
  return createHash('sha256').update(stableStringify(payload)).digest('hex')
}

function normalizeError(error) {
  if (!error) return { code: 'UNKNOWN', message: 'Unknown error' }
  if (typeof error === 'string') return { code: 'UNKNOWN', message: error }
  return {
    code: String(error.code ?? error.name ?? 'UNKNOWN'),
    message: String(error.message ?? error.reason ?? 'Unknown error')
  }
}

function delay(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted || !(ms > 0)) return resolve()
    const timer = setTimeout(finish, ms)
    function finish() {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', finish)
      resolve()
    }
    signal?.addEventListener?.('abort', finish, { once: true })
  })
}

const dispatchKey = (dispatchId) => `directwork/dispatch/${dispatchId}`

/**
 * @param {object} options
 * @param {number} [options.concurrency=1] max handlers in flight
 * @param {{get,set,update?,list?}} [options.store] durable dedup records (lib/store.js shape)
 * @param {object} [options.log]
 * @param {() => number} [options.now]
 * @param {(duplicate) => void|Promise<void>} [options.onDuplicate] observer
 * @param {'skip'|'throw'} [options.conflictPolicy='skip']
 */
export function createDispatchQueue(options = {}) {
  const {
    concurrency = 1,
    store = null,
    log = noopLog,
    now = () => Date.now(),
    onDuplicate = null,
    conflictPolicy = 'skip'
  } = options
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error('concurrency must be an integer >= 1')
  }

  const records = new Map()
  const active = new Map()
  const counters = {
    claimed: 0,
    accepted: 0,
    completed: 0,
    failed: 0,
    duplicates: 0,
    conflicts: 0
  }
  let stopping = false
  let stopReason = null

  async function loadRecord(dispatchId) {
    if (records.has(dispatchId)) return records.get(dispatchId)
    if (store && typeof store.get === 'function') {
      const saved = await store.get(dispatchKey(dispatchId))
      if (saved) {
        records.set(dispatchId, saved)
        return saved
      }
    }
    return undefined
  }

  async function saveRecord(record) {
    records.set(record.dispatchId, record)
    if (store && typeof store.set === 'function') {
      await store.set(dispatchKey(record.dispatchId), record)
    }
    return record
  }

  /**
   * Decide whether a claimed task may run. Caller holds no lock, but the
   * records map is only mutated by the single run loop.
   * @returns {Promise<{accepted:boolean, dispatchId:string|null, record?:object,
   *   duplicate?:boolean, conflict?:DispatchConflict}>}
   */
  async function admit(task) {
    const dispatchId = dispatchIdOf(task)
    if (!dispatchId) return { accepted: true, dispatchId: null, record: null }
    const digest = payloadDigest(task.payload ?? task.request ?? task)
    const existing = await loadRecord(dispatchId)

    if (!existing) {
      const record = {
        dispatchId,
        payloadDigest: digest,
        state: 'queued',
        taskId: taskIdOf(task),
        attempts: 0,
        firstSeenAt: now(),
        updatedAt: now(),
        terminal: null
      }
      await saveRecord(record)
      return { accepted: true, dispatchId, record }
    }

    if (existing.payloadDigest && existing.payloadDigest !== digest) {
      counters.conflicts += 1
      const conflict = new DispatchConflict(
        `dispatch ${dispatchId} is already bound to a different payload`,
        { dispatchId, expectedDigest: existing.payloadDigest, receivedDigest: digest }
      )
      log.error?.('dispatch-queue: dispatch payload conflict, refusing to run', {
        dispatchId
      })
      if (conflictPolicy === 'throw') throw conflict
      return { accepted: false, dispatchId, record: existing, conflict }
    }

    counters.duplicates += 1
    const duplicate = { dispatchId, state: existing.state, record: existing }
    log.info?.('dispatch-queue: duplicate dispatch skipped', duplicate)
    if (typeof onDuplicate === 'function') {
      try {
        await onDuplicate(duplicate)
      } catch (error) {
        log.warn?.('dispatch-queue: onDuplicate failed', normalizeError(error))
      }
    }
    return { accepted: false, dispatchId, record: existing, duplicate: true }
  }

  async function runOne(task, handle, admitted, signal) {
    const { record, dispatchId } = admitted
    if (record) {
      record.state = 'running'
      record.attempts += 1
      record.startedAt = now()
      record.updatedAt = now()
      await saveRecord(record)
    }
    counters.accepted += 1
    try {
      const outcome = await handle(task, { signal, dispatchId, record })
      const failed = outcome?.status === 'failed'
      if (record) {
        record.state = failed ? 'failed' : 'completed'
        record.terminal = outcome ?? null
        record.updatedAt = now()
        await saveRecord(record)
      }
      if (failed) counters.failed += 1
      else counters.completed += 1
      return outcome
    } catch (error) {
      if (record) {
        record.state = 'failed'
        record.terminal = { status: 'failed', error: normalizeError(error) }
        record.updatedAt = now()
        await saveRecord(record)
      }
      counters.failed += 1
      log.error?.('dispatch-queue: handler threw', normalizeError(error))
      return { status: 'failed', error: normalizeError(error) }
    }
  }

  /**
   * Claim -> dedup -> execute -> claim again until stopped / aborted / empty.
   *
   * `stopWhenEmpty` ends the loop after the first empty claim (tests, one-shot
   * drains); production keeps polling with `idleDelayMs`.
   */
  async function runLoop({
    claim,
    handle,
    signal,
    maxTasks = Infinity,
    stopWhenEmpty = false,
    idleDelayMs = 1000
  } = {}) {
    if (typeof claim !== 'function') throw new Error('runLoop requires claim()')
    if (typeof handle !== 'function') throw new Error('runLoop requires handle()')
    stopping = false
    stopReason = null
    const outcomes = []
    let executed = 0

    while (!stopping && !signal?.aborted && executed < maxTasks) {
      while (active.size >= concurrency) {
        await Promise.race(active.values()).catch(() => {})
      }
      if (stopping || signal?.aborted || executed >= maxTasks) break

      let task
      try {
        task = await claim()
      } catch (error) {
        if (stopping || signal?.aborted) break
        throw error
      }
      counters.claimed += 1

      if (!task) {
        if (stopWhenEmpty) break
        await delay(idleDelayMs, signal)
        continue
      }

      const admitted = await admit(task)
      if (!admitted.accepted) continue

      executed += 1
      const slotKey = admitted.dispatchId ?? `anonymous-${executed}`
      const promise = runOne(task, handle, admitted, signal).then((outcome) => {
        outcomes.push(outcome)
        return outcome
      })
      active.set(slotKey, promise)
      // Release the slot for anonymous tasks too (no dispatch id key).
      promise.then(() => active.delete(slotKey), () => active.delete(slotKey))
    }

    await Promise.allSettled([...active.values()])
    stopping = true
    return { outcomes, stats: stats(), stopReason }
  }

  function stop(reason = 'requested') {
    if (!stopping) {
      stopping = true
      stopReason = String(reason)
      log.info?.('dispatch-queue: graceful stop requested', { reason: stopReason })
    }
  }

  function stats() {
    return { ...counters, active: active.size, stopping, stopReason }
  }

  function records_() {
    return [...records.values()].map((record) => ({ ...record }))
  }

  async function recordOf(dispatchId) {
    const record = await loadRecord(dispatchId)
    return record ? { ...record } : null
  }

  return {
    admit,
    runLoop,
    stop,
    stats,
    records: records_,
    recordOf,
    isStopping: () => stopping,
    activeCount: () => active.size,
    concurrency
  }
}
