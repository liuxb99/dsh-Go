// Minimal adapter that wires the durable round checkpoint into the dispatch
// path WITHOUT editing `src/dispatch/orchestrator.mjs` (owned by C).
//
// Proposed integration for the Lead (one line in lib/index.js):
//
//   const recovery = createDispatchRecovery({ store, client, sessionFactory })
//   const orchestrator = createDispatchOrchestrator({
//     ...deps, client: recovery.client, sessionFactory: recovery.sessionFactory
//   })
//
// What it guarantees:
//   - before a session is opened, the newest checkpoint AND the previous
//     session record are read; a live attempt is resumed, never duplicated;
//   - a round whose turn already finished is not driven again: recovery only
//     re-sends the pending write-back (idempotent by dispatch id);
//   - the checkpoint is persisted BEFORE complete()/fail() is sent, so a crash
//     cannot lose a finished round;
//   - a write-back that was already reported is not sent a second time.
//
// Limitation: the sessionFactory port carries no task identity, so open/drive
// calls are correlated with their dispatch in FIFO order. That is exact for the
// orchestrator's default concurrency of 1; higher concurrency needs a task id
// in A's port (proposed in the round report).

import {
  advanceCheckpoint,
  loadCheckpoint,
  saveCheckpoint,
} from './checkpoint.js'
import {
  claimContinuation,
  continuationKey,
  decideContinuation,
  loadSession,
  releaseContinuation,
  saveSession,
} from './continuation.js'

const OUTCOME_PREFIX = 'dispatch-outcome:'

/** Key of the stored drive outcome for one round (used by write-back recovery). */
export function dispatchOutcomeKey(projectId, roundId) {
  return `${OUTCOME_PREFIX}${encodeURIComponent(projectId)}:${encodeURIComponent(roundId)}`
}

function payloadOf(task) {
  let payload = task?.payload ?? task?.dw_text ?? task?.request ?? task
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload)
    } catch {
      payload = { instruction: payload }
    }
  }
  return payload && typeof payload === 'object' ? payload : {}
}

function identityOf(task) {
  const payload = payloadOf(task)
  const taskId = task?.taskId ?? task?.task_id ?? task?.work_id ?? task?.workId ?? null
  const dispatchId = task?.dispatchId ?? task?.dispatch_id ?? task?.dispatch?.id ?? taskId
  const projectId = String(payload.project_id ?? payload.projectId ?? task?.projectId ?? task?.project_id ?? 'directwork')
  const roundId = String(payload.round ?? payload.roundId ?? payload.task_id ?? payload.taskId ?? dispatchId ?? taskId ?? 'round')
  const taskRef = String(payload.task_id ?? payload.taskId ?? taskId ?? dispatchId ?? roundId)
  const instruction = String(payload.instruction ?? payload.prompt ?? payload.text ?? payload.task ?? '').trim()
  return { taskId, dispatchId, projectId, roundId, taskRef, instruction }
}

function outcomeOutcome(outcome) {
  if (outcome && typeof outcome === 'object') {
    return {
      status: outcome.status,
      summary: outcome.summary ?? outcome.lastMessage ?? '',
      error: outcome.error ?? null,
    }
  }
  return { status: 'succeeded', summary: String(outcome ?? '') }
}

/**
 * @param {object} deps
 * @param {object} deps.store Store (lib/store.js)
 * @param {object} deps.client DirectWork client port
 * @param {object} deps.sessionFactory session module port
 * @param {() => number} [deps.now]
 * @param {object|((state: object) => object)} [deps.runtime] observed context for
 *   decideContinuation: `{ context, model, engine, lease, session, process }`
 * @param {object} [deps.log]
 */
export function createDispatchRecovery(deps = {}) {
  const { store, client: baseClient, sessionFactory: baseSessionFactory } = deps
  if (!store) throw new TypeError('createDispatchRecovery requires a store')
  if (!baseClient) throw new TypeError('createDispatchRecovery requires a client')
  if (!baseSessionFactory) throw new TypeError('createDispatchRecovery requires a sessionFactory')
  const now = deps.now ?? (() => Date.now())
  const runtimeOption = deps.runtime ?? {}
  const log = deps.log ?? { warn() {} }

  const states = new Map()
  const pending = []
  const opened = []

  function remember(task) {
    const identity = identityOf(task)
    if (!identity.taskId) return null
    const state = { ...identity, sessionId: null, plannedSessionId: null, claimTaken: false, checkpoint: null }
    states.set(identity.taskId, state)
    return state
  }

  function stateOf(taskId) {
    return taskId === null || taskId === undefined ? null : states.get(taskId) ?? null
  }

  function runtimeOf(state) {
    const value = typeof runtimeOption === 'function' ? runtimeOption(state) : runtimeOption
    return value && typeof value === 'object' ? value : {}
  }

  async function currentCheckpoint(state) {
    const checkpoint = await loadCheckpoint(store, state.projectId)
    return checkpoint !== null && checkpoint.roundId === state.roundId ? checkpoint : null
  }

  function newCheckpoint(state, phase) {
    return {
      version: 2,
      projectId: state.projectId,
      roundId: state.roundId,
      attempt: 1,
      goal: state.instruction || `dispatch ${state.roundId}`,
      plan: [state.taskRef],
      completed: [],
      next: [],
      blockers: [],
      git: { branch: '', head: '' },
      sessionId: null,
      context: { used: 0, limit: 1, reason: phase },
      lastError: null,
      createdAt: now(),
      updatedAt: now(),
    }
  }

  async function savePhase(state, phase, patch = {}) {
    const current = await currentCheckpoint(state)
    const base = current ?? newCheckpoint(state, phase)
    const next = advanceCheckpoint(base, {
      updatedAt: now(),
      sessionId: state.sessionId ?? base.sessionId,
      context: { ...base.context, reason: phase },
      ...patch,
    })
    await saveCheckpoint(store, next)
    state.checkpoint = next
    return next
  }

  async function releaseClaim(state) {
    if (!state.claimTaken) return
    const checkpoint = await currentCheckpoint(state)
    const attempt = state.claimedAttempt ?? checkpoint?.attempt ?? 1
    try {
      await releaseContinuation(store, {
        projectId: state.projectId,
        roundId: state.roundId,
        attempt,
        sessionId: state.sessionId ?? '',
      }, { now: now() })
    } catch (error) {
      log.warn?.('dispatch-recovery: claim release failed', String(error?.message ?? error))
    }
    state.claimTaken = false
    state.claimedAttempt = undefined
  }

  function syntheticOpen(sessionId) {
    const agent = {
      id: `recovery-${sessionId ?? 'none'}`,
      session: { id: sessionId ?? null },
      followup() {},
      async whenIdle() {},
      async dispose() {},
    }
    return { sessionId: sessionId ?? null, agent, handle: { async dispose() {} } }
  }

  function wrapFollowup(agent, handoff) {
    if (!agent || typeof agent.followup !== 'function') return
    const original = agent.followup.bind(agent)
    agent.followup = (message) => {
      const text = Array.isArray(message?.content)
        ? message.content.map((part) => part?.text).filter(Boolean).join('\n')
        : String(message ?? '')
      const next = {
        ...(message && typeof message === 'object' ? message : { role: 'user' }),
        content: [{ type: 'text', text: `${handoff}\n\n---\nOriginal dispatch instruction:\n${text}` }],
      }
      return original(next)
    }
  }

  const client = {
    ...baseClient,
    async claim(options) {
      const task = await baseClient.claim(options)
      if (task) remember(task)
      return task
    },
    async progress(options) {
      const state = stateOf(options?.taskId)
      if (state) {
        if (options.detail?.sessionId) state.sessionId = options.detail.sessionId
        if (options.phase === 'accepted' && !pending.includes(state.taskId)) pending.push(state.taskId)
        if (options.phase === 'blocked' || options.phase === 'rejected') {
          const index = pending.indexOf(state.taskId)
          if (index >= 0) pending.splice(index, 1)
        }
      }
      return baseClient.progress?.(options)
    },
    async renew(options) {
      return baseClient.renew?.(options)
    },
    async complete(options) {
      const state = stateOf(options?.taskId)
      if (!state) return baseClient.complete(options)
      const current = await currentCheckpoint(state)
      if (current?.context.reason === 'reported-complete') {
        return { ok: true, deduped: true }
      }
      const resultSummary = String(options.result?.summary ?? '')
      await store.set(dispatchOutcomeKey(state.projectId, state.roundId), {
        outcome: { status: 'succeeded', summary: resultSummary },
      })
      // Persist BEFORE the write-back: a crash after this point re-sends the
      // same idempotent complete() instead of re-running the round.
      await savePhase(state, 'writeback-pending-complete', { completed: [state.taskRef] })
      const response = await baseClient.complete(options)
      await savePhase(state, 'reported-complete', { next: [] })
      await releaseClaim(state)
      return response
    },
    async fail(options) {
      const state = stateOf(options?.taskId)
      if (!state) return baseClient.fail(options)
      const current = await currentCheckpoint(state)
      if (current?.context.reason === 'reported-fail') {
        return { ok: true, deduped: true }
      }
      const retryable = options.retryable === true
      const attempt = (current?.attempt ?? 1) + (retryable ? 1 : 0)
      await store.set(dispatchOutcomeKey(state.projectId, state.roundId), {
        outcome: {
          status: 'failed',
          error: options.error ?? { code: 'FAILED', message: '' },
          summary: String(options.error?.message ?? ''),
        },
      })
      await savePhase(state, retryable ? 'retry-pending' : 'writeback-pending-fail', {
        attempt,
        lastError: {
          code: String(options.error?.code ?? 'FAILED'),
          message: String(options.error?.message ?? ''),
          retryable,
        },
      })
      const response = await baseClient.fail(options)
      await savePhase(state, retryable ? 'interrupted' : 'reported-fail')
      await releaseClaim(state)
      return response
    },
  }

  const sessionFactory = {
    ...baseSessionFactory,
    async openWorkSession(options = {}) {
      const taskId = pending.shift()
      const state = stateOf(taskId)
      if (!state) return baseSessionFactory.openWorkSession(options)
      const args = { ...options }
      const checkpoint = await currentCheckpoint(state)
      let handoff = null

      if (checkpoint) {
        const phase = checkpoint.context.reason
        if (phase === 'reported-complete' || phase === 'reported-fail'
          || phase === 'writeback-pending-complete' || phase === 'writeback-pending-fail') {
          // The turn already finished: recover the write-back only.
          state.sessionId = checkpoint.sessionId
          state.checkpoint = checkpoint
          state.attempt = checkpoint.attempt
          opened.push(state)
          return syntheticOpen(checkpoint.sessionId)
        }
        const prior = checkpoint.sessionId ? await loadSession(store, checkpoint.sessionId) : null
        const claim = await store.get(continuationKey(state.projectId, state.roundId))
        const runtime = runtimeOf(state)
        const decision = decideContinuation({
          checkpoint,
          claim,
          runtime: {
            now: now(),
            process: { restarted: true },
            ...runtime,
            session: runtime.session ?? (prior === null ? undefined : {
              id: prior.id,
              exists: prior.status !== 'missing',
              status: prior.status,
              owner: prior.owner,
            }),
          },
        })
        if (decision.action === 'wait' || decision.action === 'blocked') {
          const retryable = decision.action === 'wait'
          throw Object.assign(
            new Error(`continuation ${decision.action}: ${decision.reason}`),
            // The orchestrator classifies by code, so a wait uses a retryable
            // transport-style code and a real block keeps its own code.
            { code: retryable ? 'INTERRUPTED' : 'CONTINUATION_BLOCKED', retryable },
          )
        }
        handoff = decision.handoff
        state.plannedSessionId = decision.sessionId
        state.attempt = checkpoint.attempt
        if (decision.action === 'resume-session') args.resumeSessionId = decision.sessionId
        else args.resumeSessionId = undefined
        const claimed = await claimContinuation(store, {
          projectId: state.projectId,
          roundId: state.roundId,
          attempt: checkpoint.attempt,
          sessionId: decision.sessionId,
          expectedSessionId: decision.action === 'new-session' ? checkpoint.sessionId ?? null : null,
        }, { now: now() })
        if (claimed.conflict) {
          throw Object.assign(new Error('continuation conflict: another attempt is live'), {
            code: 'INTERRUPTED',
            retryable: true,
          })
        }
        state.claimTaken = true
        state.claimedAttempt = checkpoint.attempt
      }

      const result = await baseSessionFactory.openWorkSession(args)
      state.sessionId = result?.sessionId ?? null
      if (state.sessionId) {
        await saveSession(store, {
          id: state.sessionId,
          projectId: state.projectId,
          roundId: state.roundId,
          attempt: state.attempt ?? checkpoint?.attempt ?? 1,
          status: 'running',
          owner: 'plugin',
          updatedAt: now(),
        })
        if (state.plannedSessionId && state.plannedSessionId !== state.sessionId) {
          await claimContinuation(store, {
            projectId: state.projectId,
            roundId: state.roundId,
            attempt: state.attempt ?? 1,
            sessionId: state.sessionId,
            expectedSessionId: state.plannedSessionId,
          }, { now: now() })
          state.claimedAttempt = state.attempt ?? 1
        } else if (!checkpoint) {
          await claimContinuation(store, {
            projectId: state.projectId,
            roundId: state.roundId,
            attempt: 1,
            sessionId: state.sessionId,
          }, { now: now() })
          state.claimTaken = true
          state.claimedAttempt = 1
        }
      }
      if (handoff) wrapFollowup(result?.agent, handoff)
      opened.push(state)
      return result
    },
    async driveToIdle(agent, options) {
      const state = opened.shift()
      if (!state) return baseSessionFactory.driveToIdle(agent, options)
      const phase = state.checkpoint?.context.reason
      const stored = await store.get(dispatchOutcomeKey(state.projectId, state.roundId))
      if ((phase === 'reported-complete' || phase === 'reported-fail'
        || phase === 'writeback-pending-complete' || phase === 'writeback-pending-fail')
        && stored?.outcome) {
        // Do not drive the model again; the orchestrator will only re-send the
        // write-back, which the client adapter dedupes or retries idempotently.
        return stored.outcome
      }
      const outcome = await baseSessionFactory.driveToIdle(agent, options)
      if (state.sessionId) {
        const normalized = outcomeOutcome(outcome)
        const missing = normalized.status === 'failed'
          && ['TRANSPORT', 'ABORTED'].includes(String(normalized.error?.code ?? '').toUpperCase())
        await saveSession(store, {
          id: state.sessionId,
          projectId: state.projectId,
          roundId: state.roundId,
          attempt: state.attempt ?? state.checkpoint?.attempt ?? 1,
          status: missing ? 'missing' : 'idle',
          owner: 'plugin',
          updatedAt: now(),
        })
      }
      await store.set(dispatchOutcomeKey(state.projectId, state.roundId), {
        outcome: outcomeOutcome(outcome),
      })
      return outcome
    },
  }

  return { client, sessionFactory, states: () => states }
}
