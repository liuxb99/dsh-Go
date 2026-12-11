// Integration test: the durable round checkpoint wired into the real dispatch
// orchestrator through the minimal adapter (lib/longtask/dispatch-checkpoint.js).
//
// Proves:
//   - the checkpoint is persisted BEFORE the DirectWork write-back;
//   - after a restart a reported round is not driven again and not written back
//     twice;
//   - an interrupted dispatch resumes the SAME dispatch and the SAME session;
//   - a crash between "round finished" and "write-back reported" re-sends the
//     idempotent complete() exactly once instead of re-running the round;
//   - a live parallel attempt blocks the second one.

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDispatchOrchestrator } from '../../src/dispatch/orchestrator.mjs'
import { createFileStore } from '../../lib/store.js'
import { loadCheckpoint, saveCheckpoint } from '../../lib/longtask/checkpoint.js'
import { claimContinuation, saveSession } from '../../lib/longtask/continuation.js'
import {
  createDispatchRecovery,
  dispatchOutcomeKey,
} from '../../lib/longtask/dispatch-checkpoint.js'
import { createRecordingClient, createRecordingSessionFactory } from './stubs.mjs'

const FREE_POLICY = { allow: ['subq/subq-savant-1.4-free'] }

const claimedTask = (overrides = {}) => ({
  taskId: 'work-1',
  dispatchId: 'dispatch-1',
  leaseId: 'lease-1',
  payload: {
    schema: 'dsh-directwork.dispatch.v1',
    project_id: 'Demo',
    round: 'r06',
    task_id: 'impl',
    instruction: 'do the thing',
    cwd: '/tmp/demo',
    preset: 'worker',
  },
  ...overrides,
})

function seededCheckpoint(overrides = {}) {
  return {
    version: 2,
    projectId: 'Demo',
    roundId: 'r06',
    attempt: 1,
    goal: 'do the thing',
    plan: ['impl'],
    completed: [],
    next: [],
    blockers: [],
    git: { branch: '', head: '' },
    sessionId: 'session-prev',
    context: { used: 0, limit: 1, reason: 'running' },
    lastError: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  }
}

function build(store, { claims, result, runtime, onComplete } = {}) {
  const client = createRecordingClient({ claims })
  const sessionFactory = createRecordingSessionFactory(result === undefined ? {} : { result })
  if (typeof onComplete === 'function') {
    const realComplete = client.complete
    client.complete = async (options) => onComplete(options, realComplete)
  }
  const recovery = createDispatchRecovery({ store, client, sessionFactory, now: () => 1000, runtime })
  const orchestrator = createDispatchOrchestrator({
    client: recovery.client,
    sessionFactory: recovery.sessionFactory,
    modelPolicy: FREE_POLICY,
  })
  return { client, sessionFactory, orchestrator }
}

test('checkpoint is written before the write-back, and a reported round is never re-run', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-dispatch-cp-'))
  const store = createFileStore(dir, 'longtask')
  const phasesAtComplete = []
  const first = build(store, {
    claims: [claimedTask()],
    result: { status: 'succeeded', summary: 'all good' },
    onComplete: async (options, realComplete) => {
      phasesAtComplete.push((await loadCheckpoint(store, 'Demo')).context.reason)
      return realComplete(options)
    },
  })
  await first.orchestrator.run({ maxTasks: 1 })

  assert.deepEqual(phasesAtComplete, ['writeback-pending-complete'])
  assert.equal(first.sessionFactory.opens.length, 1)
  assert.equal(first.client.calls.complete.length, 1)
  const checkpoint = await loadCheckpoint(store, 'Demo')
  assert.equal(checkpoint.context.reason, 'reported-complete')
  assert.deepEqual(checkpoint.completed, ['impl'])
  assert.deepEqual(checkpoint.next, [])

  // A new process reads the same durable files and must not repeat the round.
  const restarted = build(createFileStore(dir, 'longtask'), { claims: [claimedTask()] })
  await restarted.orchestrator.run({ maxTasks: 1 })
  assert.equal(restarted.sessionFactory.opens.length, 0)
  assert.equal(restarted.sessionFactory.drives.length, 0)
  assert.equal(restarted.client.calls.complete.length, 0)
  assert.equal(restarted.client.calls.fail.length, 0)
})

test('an interrupted dispatch resumes the same dispatch and the same session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-dispatch-resume-'))
  const store = createFileStore(dir, 'longtask')
  const first = build(store, {
    claims: [claimedTask()],
    result: { status: 'interrupted', error: { code: 'INTERRUPTED', message: 'stopped' } },
  })
  await first.orchestrator.run({ maxTasks: 1 })

  assert.equal(first.client.calls.fail.length, 1)
  assert.equal(first.client.calls.fail[0].retryable, true)
  const interrupted = await loadCheckpoint(store, 'Demo')
  assert.equal(interrupted.context.reason, 'interrupted')
  assert.equal(interrupted.attempt, 2)
  assert.equal(interrupted.roundId, 'r06')

  const restarted = build(createFileStore(dir, 'longtask'), {
    claims: [claimedTask()],
    result: { status: 'succeeded', summary: 'resumed' },
    runtime: () => ({ process: { restarted: true } }),
  })
  await restarted.orchestrator.run({ maxTasks: 1 })

  assert.equal(restarted.sessionFactory.opens.length, 1)
  assert.equal(restarted.sessionFactory.opens[0].resumeSessionId, 'session-1')
  const followup = restarted.sessionFactory.drives[0].agent.followups[0]
  assert.match(followup.content[0].text, /Do not start a second parallel attempt/)
  assert.match(followup.content[0].text, /Original dispatch instruction/)
  assert.equal(restarted.client.calls.complete.length, 1)
  assert.equal(restarted.client.calls.complete[0].result.dispatch_id, 'dispatch-1')
  assert.equal(restarted.client.calls.claim.length, 1)
})

test('a finished round with a pending write-back is not driven again; complete is re-sent once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-dispatch-writeback-'))
  const store = createFileStore(dir, 'longtask')
  await saveCheckpoint(store, seededCheckpoint({
    completed: ['impl'],
    context: { used: 0, limit: 1, reason: 'writeback-pending-complete' },
  }))
  await store.set(dispatchOutcomeKey('Demo', 'r06'), {
    outcome: { status: 'succeeded', summary: 'all good' },
  })

  const recovered = build(store, { claims: [claimedTask()] })
  await recovered.orchestrator.run({ maxTasks: 1 })
  assert.equal(recovered.sessionFactory.opens.length, 0)
  assert.equal(recovered.sessionFactory.drives.length, 0)
  assert.equal(recovered.client.calls.complete.length, 1)
  assert.equal((await loadCheckpoint(store, 'Demo')).context.reason, 'reported-complete')

  // Once reported, a third run is a no-op write-back.
  const again = build(createFileStore(dir, 'longtask'), { claims: [claimedTask()] })
  await again.orchestrator.run({ maxTasks: 1 })
  assert.equal(again.sessionFactory.opens.length, 0)
  assert.equal(again.client.calls.complete.length, 0)
})

test('a live parallel attempt blocks the second dispatch instead of opening a session', async () => {
  const store = createFileStore(await mkdtemp(join(tmpdir(), 'dsh-dispatch-parallel-')), 'longtask')
  await saveCheckpoint(store, seededCheckpoint({ sessionId: 'session-1' }))
  await saveSession(store, {
    id: 'session-1', projectId: 'Demo', roundId: 'r06', attempt: 1, status: 'idle', owner: 'plugin',
  })
  await saveSession(store, {
    id: 'other-session', projectId: 'Demo', roundId: 'r06', attempt: 1, status: 'running', owner: 'plugin',
  })
  await claimContinuation(store, {
    projectId: 'Demo', roundId: 'r06', attempt: 1, sessionId: 'other-session',
  })

  const blocked = build(store, { claims: [claimedTask()] })
  await blocked.orchestrator.run({ maxTasks: 1 })

  assert.equal(blocked.sessionFactory.opens.length, 0)
  assert.equal(blocked.client.calls.fail.length, 1)
  assert.equal(blocked.client.calls.fail[0].retryable, true)
  assert.equal(blocked.client.calls.complete.length, 0)
})
