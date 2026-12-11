/**
 * Integration: the full dispatch loop over a local fake DirectWork server.
 *
 *   DirectWork (fake HTTP server)
 *     -> claim -> dedup by dispatch id -> openWorkSession (A's interface double)
 *     -> followup(instruction) -> driveToIdle -> progress
 *     -> complete/fail write-back -> claim the next one
 *
 * Real in this test: the HTTP boundary, the orchestrator, the queue, the
 * dedup/lease/report protocol. Doubles: the DirectWork node (fake server), the
 * DirectWork client (http-client.mjs) and A's session module
 * (createRecordingSessionFactory).
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { createDispatchOrchestrator } from '../../src/dispatch/orchestrator.mjs'
import { startFakeDirectWorkServer } from '../dispatch/fake-directwork-server.mjs'
import { createHttpDirectWorkClient } from '../dispatch/http-client.mjs'
import { createRecordingSessionFactory } from '../dispatch/stubs.mjs'

const FREE_POLICY = { allow: ['subq/subq-savant-1.4-free'] }

const envelope = (instruction, overrides = {}) => ({
  schema: 'dsh-directwork.dispatch.v1',
  project_id: 'Demo',
  round: 'r06',
  task_id: 'impl',
  instruction,
  cwd: '/tmp/demo',
  ...overrides
})

const instructionOf = (agent) => agent.followups[0]?.content?.[0]?.text ?? ''

function makeOrchestrator(server) {
  const client = createHttpDirectWorkClient({ baseUrl: server.baseUrl })
  const sessionFactory = createRecordingSessionFactory({
    onDrive: async (agent) => {
      const instruction = instructionOf(agent)
      if (instruction.includes('explode')) {
        return { status: 'failed', error: { code: 'SERVER', message: 'boom' } }
      }
      return { status: 'succeeded', summary: `done: ${instruction}` }
    }
  })
  const orchestrator = createDispatchOrchestrator({
    client,
    sessionFactory,
    modelPolicy: FREE_POLICY,
    concurrency: 1,
    idleDelayMs: 5,
    stopWhenEmpty: true
  })
  return { client, sessionFactory, orchestrator }
}

test('3 dispatches: a redelivered dispatch is not re-run, results are written in order, the next is claimed', async () => {
  const server = await startFakeDirectWorkServer({ redeliverDispatches: ['d-1'] })
  try {
    await server.dispatch('d-1', envelope('task one'))
    await server.dispatch('d-2', envelope('task two'))
    await server.dispatch('d-3', envelope('task three'))

    const { sessionFactory, orchestrator } = makeOrchestrator(server)
    const { stats } = await orchestrator.run()

    // One session per dispatch id: the redelivered d-1 did not run again.
    assert.equal(sessionFactory.opens.length, 3)
    assert.deepEqual(
      sessionFactory.drives.map((drive) => instructionOf(drive.agent)),
      ['task one', 'task two', 'task three']
    )

    // Claimed d-1, redelivered d-1 (skipped as duplicate), d-2, d-3, then empty.
    assert.deepEqual(
      server.state.claims.map((claim) => claim.taskId),
      ['dw-1', 'dw-1', 'dw-2', 'dw-3', null]
    )
    assert.equal(stats.claimed, 5)
    assert.equal(stats.duplicates, 1)
    assert.equal(stats.completed, 3)

    // Terminal write-backs arrive in execution order, exactly once each.
    const completions = server.state.reports.filter((report) => report.type === 'complete')
    assert.deepEqual(completions.map((report) => report.dispatchId), ['d-1', 'd-2', 'd-3'])
    assert.deepEqual(
      completions.map((report) => report.result.summary),
      ['done: task one', 'done: task two', 'done: task three']
    )

    // Progress precedes the terminal report for each task.
    for (const task of server.state.tasks) {
      const types = server.reportsFor(task.taskId).map((report) => report.type === 'progress' ? report.phase : report.type)
      assert.deepEqual(types, ['accepted', 'running', 'reporting', 'complete'])
    }

    // The orchestrator kept claiming until the server was empty.
    assert.equal(server.state.claims.at(-1).taskId, null)
  } finally {
    await server.close()
  }
})

test('a failed dispatch is reported and the loop continues with the next one', async () => {
  const server = await startFakeDirectWorkServer()
  try {
    await server.dispatch('d-fail', envelope('explode now'))
    await server.dispatch('d-ok', envelope('task ok'))

    const { sessionFactory, orchestrator } = makeOrchestrator(server)
    const { stats } = await orchestrator.run()

    assert.equal(sessionFactory.opens.length, 2)
    const failures = server.state.reports.filter((report) => report.type === 'fail')
    assert.equal(failures.length, 1)
    assert.equal(failures[0].dispatchId, 'd-fail')
    assert.equal(failures[0].retryable, true)
    const completions = server.state.reports.filter((report) => report.type === 'complete')
    assert.deepEqual(completions.map((report) => report.dispatchId), ['d-ok'])
    assert.equal(stats.failed, 1)
    assert.equal(stats.completed, 1)
  } finally {
    await server.close()
  }
})
