/**
 * Dispatch orchestrator for dsh-directwork.
 *
 * Ownership: `lib/dispatch/orchestrator.js` in docs/INTEGRATION-CONTRACT.md;
 * this repository keeps the `src/` layout, so the module is
 * `src/dispatch/orchestrator.mjs`.
 *
 * One DirectWork task goes through:
 *
 *   claim (queue) -> parse payload -> resolve FREE model -> progress
 *     -> sessionFactory.openWorkSession(...)   (A's lib/native/session.js)
 *     -> sessionFactory.driveToIdle(agent, { signal, timeoutMs })
 *     -> client.complete(...) | client.fail(...) -> claim the next one
 *
 * Every collaborator is injected:
 *   - `client`         DirectWorkClient shape (B's lib/directwork/client.js):
 *                      claim, renew?, progress, complete, fail, heartbeat?
 *   - `sessionFactory` A's session module: openWorkSession, driveToIdle.
 *                      It is NOT available in this worktree, so the default is
 *                      an interface stub that fails loudly; tests inject a
 *                      recorded double.
 *   - `queue`          src/dispatch/queue.mjs (dedup, slots, graceful stop).
 *   - `modelPolicy`    free-model allowlist (never a paid fallback).
 */

import {
  assertFreeSelection,
  makeUserMessage,
  resolveFreeModel
} from '../session/orchestrator.mjs'
import { createDispatchQueue, dispatchIdOf, taskIdOf } from './queue.mjs'

const noopLog = { info() {}, warn() {}, error() {}, debug() {} }

const RETRYABLE_CODES = new Set([
  'RATE_LIMIT',
  'QUOTA_EXCEEDED',
  'INSUFFICIENT_QUOTA',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
  'EMPTY_RESPONSE',
  'OVERLOADED',
  'INTERRUPTED',
  'ABORTED',
  'CANCELLED'
])

/** The payload envelope carried in DirectWork `dw_text` (B's contract §2.4). */
export const DISPATCH_ENVELOPE_SCHEMA = 'dsh-directwork.dispatch.v1'
export const DISPATCH_RESULT_SCHEMA = 'dsh-directwork.result.v1'

/** Invalid dispatch payload; reported as a non-retryable failure. */
export class DispatchPayloadError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'DispatchPayloadError'
    this.code = 'DISPATCH_PAYLOAD_INVALID'
    Object.assign(this, details)
  }
}

/** A's lib/native/session.js is not part of this worktree. */
export class SessionFactoryUnavailable extends Error {
  constructor(message = 'lib/native/session.js is not available; inject a sessionFactory') {
    super(message)
    this.name = 'SessionFactoryUnavailable'
    this.code = 'SESSION_FACTORY_UNAVAILABLE'
  }
}

export const unavailableSessionFactory = {
  async openWorkSession() {
    throw new SessionFactoryUnavailable()
  },
  async driveToIdle() {
    throw new SessionFactoryUnavailable()
  }
}

function normalizeError(error) {
  if (!error) return { code: 'UNKNOWN', message: 'Unknown error' }
  if (typeof error === 'string') return { code: 'UNKNOWN', message: error }
  return {
    code: String(error.code ?? error.name ?? 'UNKNOWN'),
    message: String(error.message ?? error.reason ?? 'Unknown error')
  }
}

function toNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function truncate(text, max) {
  const value = String(text ?? '')
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

function leaseIdOf(task) {
  return task?.leaseId ?? task?.lease_id ?? null
}

/** `model`, `provider/model` or `{ provider, model }` -> selection. */
export function normalizeModelSelection(value) {
  if (!value) return null
  if (typeof value === 'string') {
    const slash = value.indexOf('/')
    if (slash > 0) return { provider: value.slice(0, slash), model: value.slice(slash + 1) }
    return { provider: undefined, model: value }
  }
  if (typeof value === 'object') {
    return { provider: value.provider ?? undefined, model: String(value.model ?? value.id ?? '') }
  }
  return null
}

/**
 * Normalize a claimed task into the fields the orchestrator needs.
 * Accepts a JSON envelope string, an envelope object, or a plain instruction.
 */
export function normalizeDispatchPayload(payload, task = {}) {
  let source = payload
  if (typeof source === 'string') {
    const text = source.trim()
    if (text.startsWith('{')) {
      try {
        source = JSON.parse(text)
      } catch {
        source = text
      }
    } else {
      source = text
    }
  }

  const base = {
    schema: null,
    instruction: '',
    projectId: task.projectId ?? task.project_id ?? null,
    round: null,
    taskRef: taskIdOf(task),
    conversationId: null,
    resumeSessionId: null,
    cwd: task.cwd ?? null,
    preset: task.preset ?? task.agentPreset ?? null,
    timeoutMs: null,
    model: null
  }

  if (typeof source === 'string') {
    if (!source) throw new DispatchPayloadError('dispatch payload has no instruction')
    return { ...base, instruction: source }
  }
  if (!source || typeof source !== 'object') {
    throw new DispatchPayloadError('dispatch payload must be a string or an object')
  }

  const instruction = String(
    source.instruction ?? source.prompt ?? source.text ?? source.task ?? ''
  ).trim()
  if (!instruction) throw new DispatchPayloadError('dispatch payload has no instruction')

  const timeoutSec = toNumber(source.limits?.timeout_sec ?? source.timeoutSec)
  return {
    ...base,
    schema: source.schema ?? null,
    instruction,
    projectId: source.project_id ?? source.projectId ?? base.projectId,
    round: source.round ?? null,
    taskRef: source.task_id ?? source.taskId ?? base.taskRef,
    conversationId: source.conversation_id ?? source.conversationId ?? null,
    resumeSessionId: source.resume_session_id ?? source.resumeSessionId ?? null,
    cwd: source.cwd ?? base.cwd,
    preset: source.preset ?? source.agent_preset ?? base.preset,
    timeoutMs: toNumber(source.timeoutMs) ?? (timeoutSec !== null ? timeoutSec * 1000 : null),
    model: normalizeModelSelection(source.model)
  }
}

/**
 * Map a driveToIdle() result to a terminal decision.
 * `driveToIdle` resolves to quiescence, not a structured turn result, so the
 * adapter derives status/error from whatever the session module returns.
 */
export function classifyDispatchOutcome(outcome) {
  const source = typeof outcome === 'string' ? { summary: outcome } : (outcome ?? {})
  const rawStatus = String(source.status ?? '').toLowerCase()
  const error = source.error ? normalizeError(source.error) : null
  const code = String(error?.code ?? source.code ?? '').toUpperCase()
  const summary = String(source.summary ?? source.lastMessage ?? '')

  if (['succeeded', 'completed', 'complete', 'idle', 'done'].includes(rawStatus)) {
    return { status: 'succeeded', reason: null, summary, error: null, retryable: false }
  }
  if (!rawStatus && !error) {
    return { status: 'succeeded', reason: null, summary, error: null, retryable: false }
  }
  const retryable = ['interrupted', 'aborted', 'timeout', 'cancelled'].includes(rawStatus)
    || RETRYABLE_CODES.has(code)
  return {
    status: 'failed',
    reason: code || rawStatus || 'failed',
    summary,
    error: error ?? { code: (rawStatus || 'FAILED').toUpperCase(), message: summary || rawStatus || 'failed' },
    retryable
  }
}

/**
 * @param {object} deps
 * @param {object} deps.client DirectWork client port (B's client shape)
 * @param {object} [deps.sessionFactory] A's session module (interface stub by default)
 * @param {object} [deps.modelPolicy] free-model allowlist `{ allow, prefer }`
 * @param {object} [deps.llm] optional catalog/free-check port for resolveFreeModel
 * @param {object} [deps.queue] src/dispatch/queue.mjs instance
 * @param {number} [deps.concurrency=1]
 * @param {object} [deps.claimOptions] passed to client.claim()
 * @param {number} [deps.leaseMs] passed to client.renew()
 * @param {number} [deps.idleDelayMs=1000]
 * @param {boolean} [deps.stopWhenEmpty=false]
 * @param {object} [deps.log]
 * @param {object} [deps.clock]
 * @param {(event) => void} [deps.report] progress observer (also recorded)
 */
export function createDispatchOrchestrator(deps = {}) {
  const {
    client,
    sessionFactory = unavailableSessionFactory,
    modelPolicy = {},
    llm,
    claimOptions = {},
    concurrency = 1,
    leaseMs,
    idleDelayMs = 1000,
    stopWhenEmpty = false,
    log = noopLog,
    clock = { now: () => Date.now() },
    report: reportPort
  } = deps
  if (!client) throw new Error('createDispatchOrchestrator requires a client')
  const queue = deps.queue ?? createDispatchQueue({ concurrency, log })

  const events = []
  const outcomes = []
  let abortController = null

  function record(event) {
    events.push(event)
    if (typeof reportPort === 'function') {
      try {
        reportPort(event)
      } catch (error) {
        log.warn?.('dispatch-orchestrator: report port failed', normalizeError(error))
      }
    }
    return event
  }

  async function progress(task, phase, detail = {}) {
    const event = record({
      dispatchId: dispatchIdOf(task),
      taskId: taskIdOf(task),
      phase,
      at: clock.now(),
      ...detail
    })
    if (typeof client.progress !== 'function') return event
    try {
      await client.progress({ taskId: event.taskId, leaseId: leaseIdOf(task), phase, detail })
    } catch (error) {
      log.warn?.('dispatch-orchestrator: progress report failed', normalizeError(error))
    }
    return event
  }

  async function failTask(task, error, options = {}) {
    const { retryable = false, ...extra } = options
    const normalized = normalizeError(error)
    try {
      if (typeof client.fail === 'function') {
        await client.fail({
          taskId: taskIdOf(task),
          leaseId: leaseIdOf(task),
          error: normalized,
          retryable
        })
      }
    } catch (reportError) {
      log.error?.('dispatch-orchestrator: fail report failed', normalizeError(reportError))
    }
    const outcome = { status: 'failed', retryable, error: normalized, ...extra }
    outcomes.push(outcome)
    return outcome
  }

  /**
   * Execute exactly one claimed task and write back its terminal state.
   * Never throws for task-level errors; they become `{ status: 'failed' }`.
   */
  async function execute(task, context = {}) {
    const dispatchId = dispatchIdOf(task)
    const taskId = taskIdOf(task)
    const startedAt = clock.now()
    const signal = context.signal

    let payload
    try {
      payload = normalizeDispatchPayload(task.payload ?? task.dw_text ?? task.request ?? task, task)
    } catch (error) {
      await progress(task, 'rejected', { reason: normalizeError(error).code })
      return failTask(task, error, { retryable: false, dispatchId, taskId })
    }

    await progress(task, 'accepted', {
      projectId: payload.projectId,
      round: payload.round,
      taskRef: payload.taskRef
    })

    let model
    try {
      model = payload.model
        ? assertFreeSelection(payload.model, modelPolicy)
        : await resolveFreeModel(modelPolicy, llm)
    } catch (error) {
      // No paid fallback: an unavailable free model blocks the dispatch.
      await progress(task, 'blocked', { reason: 'free_model_unavailable' })
      return failTask(task, error, {
        retryable: false,
        dispatchId,
        taskId,
        reason: 'free_model_unavailable'
      })
    }

    if (typeof client.renew === 'function') {
      try {
        await client.renew({ taskId, leaseId: leaseIdOf(task), leaseMs })
      } catch (error) {
        log.warn?.('dispatch-orchestrator: lease renew failed', normalizeError(error))
      }
    }

    let opened = null
    try {
      opened = await sessionFactory.openWorkSession({
        cwd: payload.cwd ?? undefined,
        preset: payload.preset ?? undefined,
        model,
        resumeSessionId: payload.resumeSessionId ?? undefined,
        seed: undefined
      })
      if (!opened?.agent) throw new Error('openWorkSession returned no agent')
      // The contract's openWorkSession() takes no prompt: deliver the
      // instruction to the session, then drive it to idle.
      if (typeof opened.agent.followup === 'function') {
        opened.agent.followup(makeUserMessage(payload.instruction, {
          kind: 'directwork',
          dispatchId,
          taskId
        }))
      } else if (typeof sessionFactory.sendPrompt === 'function') {
        await sessionFactory.sendPrompt(opened.agent, payload.instruction)
      } else {
        throw new Error('the session agent must provide followup() to receive the instruction')
      }
      await progress(task, 'running', {
        sessionId: opened.sessionId,
        model: `${model.provider}/${model.model}`
      })

      const outcome = await sessionFactory.driveToIdle(opened.agent, {
        signal,
        timeoutMs: payload.timeoutMs ?? undefined
      })
      const classified = classifyDispatchOutcome(outcome)
      const finishedAt = clock.now()

      if (classified.status === 'succeeded') {
        await progress(task, 'reporting', { outcome: 'complete' })
        const result = {
          schema: DISPATCH_RESULT_SCHEMA,
          dispatch_id: dispatchId,
          session_id: opened.sessionId ?? null,
          project_id: payload.projectId ?? null,
          round: payload.round ?? null,
          task_ref: payload.taskRef ?? null,
          status: 'succeeded',
          summary: truncate(classified.summary, 500),
          model: `${model.provider}/${model.model}`,
          started_at: new Date(startedAt).toISOString(),
          finished_at: new Date(finishedAt).toISOString()
        }
        if (typeof client.complete === 'function') {
          await client.complete({ taskId, leaseId: leaseIdOf(task), result })
        }
        const completed = {
          status: 'completed',
          dispatchId,
          taskId,
          sessionId: opened.sessionId ?? null,
          model,
          summary: classified.summary
        }
        outcomes.push(completed)
        return completed
      }

      await progress(task, 'reporting', { outcome: 'fail', reason: classified.reason })
      return failTask(task, classified.error, {
        retryable: classified.retryable,
        dispatchId,
        taskId,
        sessionId: opened.sessionId ?? null,
        reason: classified.reason
      })
    } catch (error) {
      const code = String(error?.code ?? '').toUpperCase()
      const retryable = RETRYABLE_CODES.has(code) || error?.name === 'AbortError'
      return failTask(task, error, {
        retryable,
        dispatchId,
        taskId,
        sessionId: opened?.sessionId ?? null
      })
    } finally {
      const disposable = opened?.handle?.dispose
        ? opened.handle
        : (opened?.agent?.dispose ? opened.agent : (opened?.dispose ? opened : null))
      if (disposable && typeof disposable.dispose === 'function') {
        try {
          await disposable.dispose()
        } catch (error) {
          log.warn?.('dispatch-orchestrator: dispose failed', normalizeError(error))
        }
      }
    }
  }

  /** Claim -> execute -> claim again until stopped, aborted or (optionally) empty. */
  function run({ signal, maxTasks = Infinity } = {}) {
    const controller = new AbortController()
    abortController = controller
    const effectiveSignal = signal ?? controller.signal
    return queue
      .runLoop({
        claim: () => client.claim(claimOptions),
        handle: (task, context) => execute(task, context),
        signal: effectiveSignal,
        maxTasks,
        stopWhenEmpty,
        idleDelayMs
      })
      .finally(() => {
        abortController = null
      })
  }

  /**
   * Graceful stop: stop claiming, drain in-flight tasks. `abort: true` also
   * aborts the signal handed to driveToIdle so a running turn is interrupted
   * (it is then reported as a retryable failure).
   */
  function stop({ abort = false, reason = 'requested' } = {}) {
    queue.stop(reason)
    if (abort && abortController) abortController.abort(reason)
  }

  return {
    execute,
    run,
    stop,
    queue,
    makeUserMessage,
    events: () => events.map((event) => ({ ...event })),
    outcomes: () => outcomes.map((outcome) => ({ ...outcome })),
    stats: () => queue.stats(),
    records: () => queue.records()
  }
}
