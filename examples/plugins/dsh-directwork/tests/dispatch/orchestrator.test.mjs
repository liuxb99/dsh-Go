import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createDispatchOrchestrator,
  normalizeDispatchPayload
} from '../../src/dispatch/orchestrator.mjs'
import {
  createRecordingClient,
  createRecordingSessionFactory,
  waitFor
} from './stubs.mjs'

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
    resume_session_id: 'session-prev'
  },
  ...overrides
})

test('execute pins the free model, delivers the instruction, reports progress and completes', async () => {
  const client = createRecordingClient()
  const sessionFactory = createRecordingSessionFactory({
    result: { status: 'succeeded', summary: 'all good' }
  })
  const orchestrator = createDispatchOrchestrator({ client, sessionFactory, modelPolicy: FREE_POLICY })

  const outcome = await orchestrator.execute(claimedTask())

  assert.equal(outcome.status, 'completed')
  assert.deepEqual(sessionFactory.opens[0].model, { provider: 'subq', model: 'subq-savant-1.4-free' })
  assert.equal(sessionFactory.opens[0].cwd, '/tmp/demo')
  assert.equal(sessionFactory.opens[0].preset, 'worker')
  assert.equal(sessionFactory.opens[0].resumeSessionId, 'session-prev')
  const followup = sessionFactory.drives[0].agent.followups[0]
  assert.equal(followup.content[0].text, 'do the thing')
  assert.equal(followup.source.dispatchId, 'dispatch-1')

  assert.deepEqual(client.calls.progress.map((call) => call.phase), ['accepted', 'running', 'reporting'])
  assert.equal(client.calls.complete.length, 1)
  assert.equal(client.calls.complete[0].result.dispatch_id, 'dispatch-1')
  assert.equal(client.calls.complete[0].result.project_id, 'Demo')
  assert.equal(client.calls.fail.length, 0)
  assert.deepEqual(sessionFactory.disposals, ['session-1'])
  assert.equal(client.calls.renew.length, 1)
})

test('an empty free-model allowlist blocks the dispatch without opening a session', async () => {
  const client = createRecordingClient()
  const sessionFactory = createRecordingSessionFactory()
  const orchestrator = createDispatchOrchestrator({ client, sessionFactory, modelPolicy: {} })

  const outcome = await orchestrator.execute(claimedTask())

  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.retryable, false)
  assert.equal(outcome.reason, 'free_model_unavailable')
  assert.equal(sessionFactory.opens.length, 0)
  assert.equal(client.calls.complete.length, 0)
  assert.equal(client.calls.fail.length, 1)
  assert.deepEqual(client.calls.progress.map((call) => call.phase), ['accepted', 'blocked'])
})

test('a session factory failure is reported as a retryable fail for transport codes', async () => {
  const client = createRecordingClient()
  const sessionFactory = {
    async openWorkSession() {
      throw Object.assign(new Error('socket closed'), { code: 'TRANSPORT' })
    },
    async driveToIdle() {
      throw new Error('must not be reached')
    }
  }
  const orchestrator = createDispatchOrchestrator({ client, sessionFactory, modelPolicy: FREE_POLICY })

  const outcome = await orchestrator.execute(claimedTask())

  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.retryable, true)
  assert.equal(client.calls.fail[0].retryable, true)
  assert.equal(client.calls.fail[0].error.code, 'TRANSPORT')
  assert.equal(client.calls.complete.length, 0)
})

test('an interrupted drive is a retryable failure', async () => {
  const client = createRecordingClient()
  const sessionFactory = createRecordingSessionFactory({
    result: { status: 'interrupted', error: { code: 'INTERRUPTED', message: 'stopped' } }
  })
  const orchestrator = createDispatchOrchestrator({ client, sessionFactory, modelPolicy: FREE_POLICY })

  const outcome = await orchestrator.execute(claimedTask())

  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.retryable, true)
  assert.equal(client.calls.fail[0].retryable, true)
})

test('an invalid payload is rejected before any session is opened', async () => {
  const client = createRecordingClient()
  const sessionFactory = createRecordingSessionFactory()
  const orchestrator = createDispatchOrchestrator({ client, sessionFactory, modelPolicy: FREE_POLICY })

  const outcome = await orchestrator.execute(claimedTask({ payload: { schema: 'x' } }))

  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.retryable, false)
  assert.equal(outcome.error.code, 'DISPATCH_PAYLOAD_INVALID')
  assert.equal(sessionFactory.opens.length, 0)
  assert.deepEqual(client.calls.progress.map((call) => call.phase), ['rejected'])
})

test('graceful stop with abort interrupts the running turn and reports a retryable fail', async () => {
  const client = createRecordingClient({ claims: [claimedTask(), claimedTask({ taskId: 'work-2', dispatchId: 'dispatch-2' })] })
  const sessionFactory = createRecordingSessionFactory({
    onDrive: (agent, { signal }) => new Promise((resolve) => {
      signal?.addEventListener('abort', () => {
        resolve({ status: 'interrupted', error: { code: 'INTERRUPTED', message: 'aborted' } })
      }, { once: true })
    })
  })
  const orchestrator = createDispatchOrchestrator({
    client,
    sessionFactory,
    modelPolicy: FREE_POLICY,
    stopWhenEmpty: true
  })

  const run = orchestrator.run()
  await waitFor(() => sessionFactory.drives.length === 1)
  orchestrator.stop({ abort: true, reason: 'test-stop' })
  const { stats } = await run

  assert.equal(sessionFactory.opens.length, 1)
  assert.equal(client.calls.fail.length, 1)
  assert.equal(client.calls.fail[0].retryable, true)
  assert.equal(stats.stopping, true)
  assert.equal(stats.stopReason, 'test-stop')
})

test('normalizeDispatchPayload accepts a plain instruction and an envelope string', () => {
  const plain = normalizeDispatchPayload('just do it')
  assert.equal(plain.instruction, 'just do it')

  const envelope = normalizeDispatchPayload(JSON.stringify({
    schema: 'dsh-directwork.dispatch.v1',
    instruction: 'from json',
    limits: { timeout_sec: 60 }
  }))
  assert.equal(envelope.instruction, 'from json')
  assert.equal(envelope.timeoutMs, 60000)
})
