import test from 'node:test'
import assert from 'node:assert/strict'

import { createDispatchQueue, payloadDigest } from '../../src/dispatch/queue.mjs'
import { createMemoryStore, createScriptedClaimSource } from './stubs.mjs'

const task = (dispatchId, payload = { instruction: dispatchId }) => ({
  taskId: `t-${dispatchId}`,
  dispatchId,
  payload,
  leaseId: `lease-${dispatchId}`
})

test('the same dispatch claimed twice is executed once', async () => {
  const queue = createDispatchQueue()
  const source = createScriptedClaimSource([task('d-1'), task('d-1'), task('d-1')])
  let executions = 0

  const { stats } = await queue.runLoop({
    claim: source,
    handle: async () => {
      executions += 1
      return { status: 'completed' }
    },
    stopWhenEmpty: true
  })

  assert.equal(executions, 1)
  assert.equal(stats.claimed, 4) // 3 deliveries + the final empty claim
  assert.equal(stats.duplicates, 2)
  assert.equal(stats.completed, 1)
  assert.equal((await queue.recordOf('d-1')).state, 'completed')
})

test('a changed payload under the same dispatch id is a conflict, never executed', async () => {
  const queue = createDispatchQueue()
  const source = createScriptedClaimSource([
    task('d-2', { instruction: 'first' }),
    task('d-2', { instruction: 'changed' })
  ])
  let executions = 0

  const { stats } = await queue.runLoop({
    claim: source,
    handle: async () => {
      executions += 1
      return { status: 'completed' }
    },
    stopWhenEmpty: true
  })

  assert.equal(executions, 1)
  assert.equal(stats.conflicts, 1)
  assert.equal(stats.duplicates, 0)
  const record = await queue.recordOf('d-2')
  assert.equal(record.payloadDigest, payloadDigest({ instruction: 'first' }))
  assert.equal(record.state, 'completed')
})

test('concurrency slots bound the number of handlers in flight', async () => {
  const queue = createDispatchQueue({ concurrency: 2 })
  const source = createScriptedClaimSource([task('c-1'), task('c-2'), task('c-3'), task('c-4')])
  let active = 0
  let maxActive = 0

  const { stats } = await queue.runLoop({
    claim: source,
    handle: async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 10))
      active -= 1
      return { status: 'completed' }
    },
    stopWhenEmpty: true
  })

  assert.equal(maxActive, 2)
  assert.equal(stats.completed, 4)
})

test('graceful stop drains the in-flight task and claims no more', async () => {
  const queue = createDispatchQueue({ concurrency: 1 })
  const source = createScriptedClaimSource([task('s-1'), task('s-2'), task('s-3')])
  const started = []
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })

  const run = queue.runLoop({
    claim: source,
    handle: async (claimed) => {
      started.push(claimed.dispatchId)
      await gate
      return { status: 'completed' }
    },
    idleDelayMs: 5
  })

  while (started.length === 0) await new Promise((resolve) => setTimeout(resolve, 5))
  queue.stop('test-stop')
  release()
  const { stats, stopReason } = await run

  assert.deepEqual(started, ['s-1'])
  assert.equal(stats.stopping, true)
  assert.equal(stopReason, 'test-stop')
  assert.equal(stats.completed, 1)
})

test('dedup records survive in an injected Store (restart replay is skipped)', async () => {
  const store = createMemoryStore()

  const first = createDispatchQueue({ store })
  await first.runLoop({
    claim: createScriptedClaimSource([task('p-1')]),
    handle: async () => ({ status: 'completed' }),
    stopWhenEmpty: true
  })

  const second = createDispatchQueue({ store })
  let executions = 0
  const { stats } = await second.runLoop({
    claim: createScriptedClaimSource([task('p-1')]),
    handle: async () => {
      executions += 1
      return { status: 'completed' }
    },
    stopWhenEmpty: true
  })

  assert.equal(executions, 0)
  assert.equal(stats.duplicates, 1)
})

test('a task without a dispatch id always runs (no dedup key)', async () => {
  const queue = createDispatchQueue()
  const source = createScriptedClaimSource([{ taskId: 'x-1' }, { taskId: 'x-2' }])
  let executions = 0

  const { stats } = await queue.runLoop({
    claim: source,
    handle: async () => {
      executions += 1
      return { status: 'completed' }
    },
    stopWhenEmpty: true
  })

  assert.equal(executions, 2)
  assert.equal(stats.duplicates, 0)
})

test('a failed handler is recorded and the loop keeps claiming', async () => {
  const queue = createDispatchQueue()
  const source = createScriptedClaimSource([task('f-1'), task('ok-1')])

  const { stats } = await queue.runLoop({
    claim: source,
    handle: async (claimed) => (claimed.dispatchId === 'f-1'
      ? { status: 'failed', error: { code: 'BOOM', message: 'boom' } }
      : { status: 'completed' }),
    stopWhenEmpty: true
  })

  assert.equal(stats.failed, 1)
  assert.equal(stats.completed, 1)
  assert.equal((await queue.recordOf('f-1')).state, 'failed')
})
