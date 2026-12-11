import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'

import { startFakeDirectWork, seedTask, isUuid } from './fake-directwork-server.mjs'
import { SupabaseQueueClient, DirectWorkQueueError, CLAIM_NODE_KEYS, MAX_SLOTS } from './queue-client.mjs'
import {
  DirectWorkClient,
  DirectWorkHttpError,
  DispatchConflictError,
  makeDispatchId,
  mapWorkState,
  retryDecision,
} from './work-client.mjs'
import { WorkerRegistry, RegistryError, canTransition, transition } from './worker-registry.mjs'
import { assertNoConversationLogs, buildWorkReport, redactSecrets, ReportPolicyError } from './policy.mjs'

async function withFake(fn) {
  const fake = await startFakeDirectWork()
  try {
    return await fn(fake)
  } finally {
    await fake.close()
  }
}

function queueClient(fake, options = {}) {
  return new SupabaseQueueClient({
    accessToken: fake.token,
    node: 'DEBIAN',
    baseUrl: fake.url,
    projectRef: fake.projectRef,
    ...options,
  })
}

function workClient(fake) {
  return new DirectWorkClient({ baseUrl: fake.url, requestTimeoutMs: 2000 })
}

const workSpec = (overrides = {}) => ({
  dispatchId: 'dpg-demo-r1-impl-aaaaaaaaaaaa',
  command: 'node worker.mjs --task impl',
  cwd: '/tmp/demo-round',
  project: 'Demo',
  timeoutSec: 60,
  ...overrides,
})

// ---------------------------------------------------------------------------
// Supabase queue
// ---------------------------------------------------------------------------

test('queue discovers the DirectWork project by name and authenticates every request', async () => {
  await withFake(async (fake) => {
    const client = new SupabaseQueueClient({ accessToken: fake.token, node: 'DEBIAN', baseUrl: fake.url })
    assert.equal(await client.resolveProjectRef(), fake.projectRef)
    assert.ok(fake.db.requestLog.some((entry) => entry.path === '/v1/projects'))
    assert.ok(fake.db.requestLog.every((entry) => entry.authorized))
    // Nothing written anywhere may contain the token.
    assert.ok(!JSON.stringify(fake.db.queryLog).includes(fake.token))
  })
})

test('claim emits DirectWork claim SQL and maps rows to task references', async () => {
  await withFake(async (fake) => {
    const first = seedTask(fake.db, { node: 'DEBIAN', dw_text: 'TASK / one' })
    const second = seedTask(fake.db, { node: 'DEBIAN', dw_text: 'TASK / two' })
    const client = queueClient(fake)
    const tasks = await client.claim(2)
    assert.equal(tasks.length, 2)
    assert.deepEqual(new Set(tasks.map((t) => t.requestId)), new Set([first.request_id, second.request_id]))
    assert.ok(tasks.every((t) => typeof t.dwText === 'string' && t.dwText.startsWith('TASK /')))
    for (const task of tasks) {
      assert.equal(fake.db.tasks.get(task.requestId).status, 'claimed')
      assert.equal(fake.db.tasks.get(task.requestId).claimed_by, 'DEBIAN')
    }
    assert.ok(fake.db.queryLog.some((sql) => sql === "select request_id,dw_text from public.directwork_task_claim_batch('DEBIAN',2)"))
    assert.ok(fake.db.events.filter((e) => e.status === 'claimed' && e.checkpoint === 'CLAIMED').length === 2)
  })
})

test('claim clamps to the hard 4-slot cap', async () => {
  await withFake(async (fake) => {
    for (let i = 0; i < 5; i += 1) seedTask(fake.db, { node: 'DEBIAN', dw_text: `TASK / ${i}` })
    const client = queueClient(fake, { slots: 9 })
    assert.equal(client.slots, MAX_SLOTS)
    const tasks = await client.claim(10)
    assert.equal(tasks.length, 4)
    assert.ok(fake.db.queryLog.at(-1).endsWith("'DEBIAN',4)"))
  })
})

test('a node key the database would reject fails before any request', async () => {
  await withFake(async (fake) => {
    assert.throws(() => queueClient(fake, { node: 'PHONE-9' }), (error) => error.code === 'invalid_node')
    assert.equal(fake.db.requestLog.length, 0)
    assert.equal(CLAIM_NODE_KEYS.length, 5)
  })
})

test('two concurrent claims never hand out the same task', async () => {
  await withFake(async (fake) => {
    for (let i = 0; i < 4; i += 1) seedTask(fake.db, { node: null, dw_text: `TASK / pool ${i}` })
    const oda = queueClient(fake, { node: 'ODA' })
    const o87 = queueClient(fake, { node: 'O87' })
    const [a, b] = await Promise.all([oda.claim(2), o87.claim(2)])
    const ids = [...a, ...b].map((task) => task.requestId)
    assert.equal(ids.length, 4)
    assert.equal(new Set(ids).size, 4)
    assert.equal([...fake.db.tasks.values()].filter((t) => t.status === 'claimed').length, 4)
  })
})

test('heartbeat is one latest row per node with a 15 s throttle and 45 s freshness', async () => {
  await withFake(async (fake) => {
    let now = Date.parse('2026-12-11T00:00:00Z')
    fake.db.now = () => now
    const client = queueClient(fake)
    seedTask(fake.db, { node: 'DEBIAN' })
    await client.claim(1)
    assert.equal(fake.db.pulse.size, 1)
    const first = fake.db.pulse.get('DEBIAN')

    now += 5000
    seedTask(fake.db, { node: 'DEBIAN' })
    await client.claim(1)
    assert.equal(fake.db.pulse.size, 1)
    assert.equal(fake.db.pulse.get('DEBIAN'), first, 'inside the 15 s throttle the row is not rewritten')

    now += 20000
    seedTask(fake.db, { node: 'DEBIAN' })
    await client.claim(1)
    assert.equal(fake.db.pulse.size, 1)
    assert.notEqual(fake.db.pulse.get('DEBIAN'), first)

    assert.equal((await client.claimPollState({ now })).state, 'FRESH_CLAIM_POLL')
    assert.equal((await client.claimPollState({ now: now + 60000 })).state, 'STALE_CLAIM_POLL')
  })
})

test('step batch maps the DirectWork dbStep shape and accepts only an applied receipt', async () => {
  await withFake(async (fake) => {
    const task = seedTask(fake.db, { node: 'DEBIAN', status: 'claimed', claimed_by: 'DEBIAN' })
    const client = queueClient(fake)
    const rows = await client.stepBatch([{
      request_id: task.request_id,
      node: 'DEBIAN',
      status: 'running',
      checkpoint: 'STARTED',
      message: 'dispatching .dw to local :8787',
      progress: { slot: 1, generation: 'g1' },
      job_id: '',
      result: null,
    }])
    assert.deepEqual(rows, [{ request_id: task.request_id, applied: true }])
    const updated = fake.db.tasks.get(task.request_id)
    assert.equal(updated.status, 'running')
    assert.equal(updated.checkpoint, 'STARTED')
    assert.deepEqual(updated.progress, { slot: 1, generation: 'g1' })

    const sql = fake.db.queryLog.find((q) => q.startsWith('select * from public.directwork_task_step_batch('))
    assert.ok(sql.endsWith("'::jsonb)"))
    const payload = JSON.parse(sql.slice(sql.indexOf("('") + 2, sql.lastIndexOf("'::jsonb)")))
    assert.deepEqual(Object.keys(payload[0]).sort(), ['checkpoint', 'job_id', 'message', 'node', 'progress', 'request_id', 'result', 'status'])
  })
})

test('step batch refuses an unapplied or mismatched receipt instead of acknowledging it', async () => {
  await withFake(async (fake) => {
    const foreign = seedTask(fake.db, { node: 'ODA', status: 'claimed', claimed_by: 'ODA' })
    const client = queueClient(fake)
    await assert.rejects(
      client.stepBatch([{ request_id: foreign.request_id, node: 'DEBIAN', status: 'running' }]),
      (error) => error.code === 'step_not_applied',
    )

    const mine = seedTask(fake.db, { node: 'DEBIAN', status: 'claimed', claimed_by: 'DEBIAN' })
    fake.db.stepReceiptOverride = (steps) => steps.map(() => ({ request_id: crypto.randomUUID(), applied: true }))
    await assert.rejects(
      client.stepBatch([{ request_id: mine.request_id, node: 'DEBIAN', status: 'running' }]),
      (error) => error.code === 'step_receipt_mismatch',
    )
    fake.db.stepReceiptOverride = () => []
    await assert.rejects(
      client.stepBatch([{ request_id: mine.request_id, node: 'DEBIAN', status: 'running' }]),
      (error) => error.code === 'step_receipt_mismatch',
    )
    fake.db.stepReceiptOverride = null
  })
})

test('publish validates the node allow-list and payload bounds', async () => {
  await withFake(async (fake) => {
    const client = queueClient(fake, { node: 'ODA' })
    const published = await client.publish('TASK / hello')
    assert.ok(isUuid(published.requestId))
    assert.equal(fake.db.tasks.get(published.requestId).status, 'published')
    assert.equal(fake.db.tasks.get(published.requestId).node, 'ODA')

    await assert.rejects(queueClient(fake, { node: 'DEBIAN' }).publish('TASK / nope'), (error) => error.code === 'invalid_publish_node')
    await assert.rejects(client.publish('bad\0payload'), (error) => error.code === 'invalid_dw_text')
    await assert.rejects(client.publish('   '), (error) => error.code === 'invalid_dw_text')
  })
})

test('bound publish is idempotent for the same uuid and payload and rejects a different payload', async () => {
  await withFake(async (fake) => {
    const client = queueClient(fake, { node: 'ODA' })
    const requestId = crypto.randomUUID()
    const first = await client.publishBound(requestId, 'TASK / bound')
    assert.equal(first.replayed, false)
    const second = await client.publishBound(requestId, 'TASK / bound')
    assert.equal(second.replayed, true)
    assert.equal(fake.db.tasks.size, 1)
    await assert.rejects(client.publishBound(requestId, 'TASK / changed'), (error) => error.code === 'publish_conflict')
  })
})

test('orphan reaping republishes only old unowned claims and keeps owned ones', async () => {
  await withFake(async (fake) => {
    const now = Date.parse('2026-12-11T01:00:00Z')
    fake.db.now = () => now
    const old = seedTask(fake.db, { node: 'DEBIAN', status: 'claimed', claimed_by: 'DEBIAN', created_at: new Date(now - 300000).toISOString(), updated_at: new Date(now - 120000).toISOString() })
    const fresh = seedTask(fake.db, { node: 'DEBIAN', status: 'claimed', claimed_by: 'DEBIAN', updated_at: new Date(now - 1000).toISOString() })
    const owned = seedTask(fake.db, { node: 'DEBIAN', status: 'claimed', claimed_by: 'DEBIAN', updated_at: new Date(now - 120000).toISOString() })

    const client = queueClient(fake)
    const recovered = await client.reapClaimedOrphans({ ownedRequestIds: [owned.request_id] })
    assert.deepEqual(recovered, [old.request_id])
    assert.equal(fake.db.tasks.get(old.request_id).status, 'published')
    assert.equal(fake.db.tasks.get(fresh.request_id).status, 'claimed')
    assert.equal(fake.db.tasks.get(owned.request_id).status, 'claimed')
    assert.ok(fake.db.events.some((e) => e.request_id === old.request_id && e.checkpoint === 'CLAIM_RECOVERED'))
    assert.match(fake.db.queryLog.at(-1), new RegExp(`request_id not in \\('${owned.request_id}'\\)`))

    await assert.rejects(client.reapClaimedOrphans({ ownedRequestIds: ["x' or 1=1 --"] }), (error) => error.code === 'invalid_request_id')
  })
})

test('stale reaping fails only tasks with no progress inside the window', async () => {
  await withFake(async (fake) => {
    const now = Date.parse('2026-12-11T02:00:00Z')
    fake.db.now = () => now
    const stale = seedTask(fake.db, { node: 'DEBIAN', status: 'running', claimed_by: 'DEBIAN', progress: { generation: 'old' }, updated_at: new Date(now - 16 * 60000).toISOString() })
    const fresh = seedTask(fake.db, { node: 'DEBIAN', status: 'running', claimed_by: 'DEBIAN', updated_at: new Date(now - 60000).toISOString() })
    const client = queueClient(fake)
    const reaped = await client.reapStale()
    assert.deepEqual(reaped, [stale.request_id])
    assert.equal(fake.db.tasks.get(stale.request_id).status, 'failed')
    assert.equal(fake.db.tasks.get(stale.request_id).checkpoint, 'STALE')
    assert.equal(fake.db.tasks.get(fresh.request_id).status, 'running')
  })
})

// ---------------------------------------------------------------------------
// Local work plane
// ---------------------------------------------------------------------------

test('submit is idempotent by dispatch id and payload digest', async () => {
  await withFake(async (fake) => {
    const client = workClient(fake)
    const first = await client.submitWork(workSpec())
    const replay = await client.submitWork(workSpec())
    assert.equal(first.work_id, replay.work_id)
    assert.equal(fake.db.works.size, 1)
  })
})

test('submit conflicts when the same dispatch id carries a different payload', async () => {
  await withFake(async (fake) => {
    const client = workClient(fake)
    await client.submitWork(workSpec())
    await assert.rejects(client.submitWork(workSpec({ command: 'node worker.mjs --task review' })), DispatchConflictError)
    assert.equal(fake.db.works.size, 1)
  })
})

test('work status, events and cancel follow the durable record', async () => {
  await withFake(async (fake) => {
    const client = workClient(fake)
    const work = await client.submitWork(workSpec())
    assert.equal((await client.getWork(work.work_id)).status, 'pending')
    const events = await client.events(work.work_id)
    assert.equal(events.events[0].type, 'accepted')
    await client.cancel(work.work_id)
    assert.equal((await client.getWork(work.work_id)).status, 'cancelled')
  })
})

test('retry is refused unless DirectWork has a confirmed failed exit', async () => {
  await withFake(async (fake) => {
    const client = workClient(fake)
    const work = await client.submitWork(workSpec())
    await assert.rejects(client.retry(work.work_id), (error) => error instanceof DirectWorkHttpError && error.status === 400 && /cannot be retried/.test(JSON.stringify(error.result.payload)))

    const record = fake.db.works.get(work.work_id)
    Object.assign(record, { status: 'failed', exit_code: 0, started_at: new Date().toISOString(), finished_at: new Date().toISOString() })
    assert.equal(retryDecision(record).allowed, false)
    await assert.rejects(client.retry(work.work_id))

    record.exit_code = 2
    assert.equal(retryDecision(record).allowed, true)
    await client.retry(work.work_id)
    assert.equal(fake.db.works.get(work.work_id).status, 'pending')
  })
})

test('waitForTerminal polls until a terminal status', async () => {
  await withFake(async (fake) => {
    const client = workClient(fake)
    const work = await client.submitWork(workSpec({ dispatchId: 'dpg-demo-r1-wait-bbbbbbbbbbbb' }))
    setTimeout(() => {
      const record = fake.db.works.get(work.work_id)
      Object.assign(record, { status: 'succeeded', exit_code: 0, started_at: new Date().toISOString(), finished_at: new Date().toISOString() })
    }, 30)
    const done = await client.waitForTerminal(work.work_id, { pollMs: 10, timeoutMs: 2000 })
    assert.equal(done.status, 'succeeded')
  })
})

test('artifact metadata and receipt completion are exposed and mapped to done', async () => {
  await withFake(async (fake) => {
    const client = workClient(fake)
    const work = await client.submitWork(workSpec())
    fake.db.artifacts.set(work.work_id, [{ relative_path: 'out/report.md', sha256: 'a'.repeat(64), kind: 'file' }])
    fake.db.receipts.set('dw-local-1', { complete: true, completion_status: 'EVIDENCE_COMPLETE' })
    const artifacts = await client.artifacts(work.work_id)
    assert.equal(artifacts.artifacts.length, 1)
    const receipt = await client.receipt('dw-local-1')
    assert.equal(receipt.complete, true)
    assert.equal(mapWorkState({ status: 'succeeded' }, { receipt }), 'done')
    assert.equal(mapWorkState({ status: 'succeeded' }), 'done_unverified')
  })
})

test('state mapping covers every documented DirectWork status', () => {
  assert.equal(mapWorkState({ status: 'pending' }), 'queued')
  assert.equal(mapWorkState({ status: 'claimed' }), 'assigned')
  assert.equal(mapWorkState({ status: 'running' }), 'executing')
  assert.equal(mapWorkState({ status: 'succeeded' }), 'done_unverified')
  assert.equal(mapWorkState({ status: 'failed', exit_code: 0 }), 'failed_uncertain')
  assert.equal(mapWorkState({ status: 'failed', exit_code: 1, started_at: 'a', finished_at: 'b' }), 'failed_retryable')
  assert.equal(mapWorkState({ status: 'timed_out' }), 'failed_uncertain')
  assert.equal(mapWorkState({ status: 'cancelled' }), 'cancelled')
  assert.equal(mapWorkState({ status: 'weird' }), 'unknown')
  assert.equal(mapWorkState(null), 'unknown')
})

test('dispatch ids are deterministic per logical task and change with the payload', () => {
  const ref = { projectId: 'Demo', roundId: '3', taskId: 'impl', payloadSha256: 'a'.repeat(64) }
  assert.equal(makeDispatchId(ref), makeDispatchId(ref))
  assert.match(makeDispatchId(ref), /^dpg-demo-r3-impl-[0-9a-f]{12}$/)
  assert.notEqual(makeDispatchId(ref), makeDispatchId({ ...ref, payloadSha256: 'b'.repeat(64) }))
})

// ---------------------------------------------------------------------------
// Worker registry and report policy
// ---------------------------------------------------------------------------

test('worker state machine only allows documented transitions', () => {
  assert.equal(transition('offline', 'online'), 'online')
  assert.equal(transition('online', 'idle'), 'idle')
  assert.equal(transition('idle', 'busy'), 'busy')
  assert.equal(transition('busy', 'idle'), 'idle')
  assert.equal(transition('busy', 'offline'), 'offline')
  assert.equal(canTransition('offline', 'busy'), false)
  assert.throws(() => transition('offline', 'busy'), (error) => error.code === 'invalid_transition')
})

test('heartbeat keeps exactly one row per device', () => {
  const registry = new WorkerRegistry()
  registry.heartbeat({ deviceId: 'phone-b', state: 'idle', capacity: 4, activeTasks: 0 })
  registry.heartbeat({ deviceId: 'phone-b', state: 'busy', capacity: 4, activeTasks: 2 })
  assert.equal(registry.devices.size, 1)
  const row = registry.device('phone-b')
  assert.equal(row.state, 'busy')
  assert.equal(row.active_tasks, 2)
})

test('lease renewal, expiry and release keep the record forever', () => {
  let now = 1_000_000
  const registry = new WorkerRegistry({ now: () => now })
  registry.acquireLease('task-1', { holder: 'agent-b', ttlMs: 1000 })
  assert.equal(registry.leaseStatus('task-1').state, 'active')
  assert.throws(() => registry.acquireLease('task-1', { holder: 'agent-c', ttlMs: 1000 }), (error) => error.code === 'lease_held')

  now += 1500
  assert.equal(registry.leaseStatus('task-1').state, 'expired')
  registry.renewLease('task-1', { holder: 'agent-b', ttlMs: 1000 })
  assert.equal(registry.leaseStatus('task-1').state, 'active')
  registry.releaseLease('task-1', { holder: 'agent-b' })
  assert.equal(registry.leaseStatus('task-1').state, 'released')
  assert.equal(registry.leases.size, 1, 'a released lease is history, not a deletion')
})

test('dispatch dedup records are never deleted', () => {
  const registry = new WorkerRegistry()
  assert.equal(registry.markDispatch('dpg-1', { payloadSha256: 'a'.repeat(64) }).status, 'new')
  assert.equal(registry.markDispatch('dpg-1', { payloadSha256: 'a'.repeat(64), workId: 'dw-1' }).status, 'duplicate')
  assert.equal(registry.markDispatch('dpg-1', { payloadSha256: 'b'.repeat(64) }).status, 'conflict')
  assert.equal(registry.dedup.size, 1)
  assert.equal(registry.dedup.get('dpg-1').work_id, 'dw-1')
})

test('reports keep at most five rounds per scope and overwrite the same round', () => {
  const registry = new WorkerRegistry()
  for (let round = 1; round <= 6; round += 1) registry.recordReport({ scope: 'agent', scopeId: 'agent-b', round: `r${round}`, report: { summary: `round ${round}` } })
  const kept = registry.reportsFor('agent', 'agent-b')
  assert.equal(kept.length, 5)
  assert.equal(kept[0].round, 'r2')
  assert.equal(kept.at(-1).round, 'r6')

  registry.recordReport({ scope: 'agent', scopeId: 'agent-b', round: 'r6', report: { summary: 'round 6 rewritten' } })
  const rewritten = registry.reportsFor('agent', 'agent-b')
  assert.equal(rewritten.length, 5)
  assert.equal(rewritten.at(-1).report.summary, 'round 6 rewritten')

  registry.recordReport({ scope: 'project', scopeId: 'Demo', round: 'r1', report: { summary: 'project report' } })
  assert.equal(registry.reportsFor('project', 'Demo').length, 1)
  assert.equal(registry.reportsFor('agent', 'agent-b').length, 5)
})

test('conversation logs and oversized blobs are rejected from reports', () => {
  assert.throws(() => assertNoConversationLogs({ transcript: 'user: hi' }), (error) => error.code === 'forbidden_field')
  assert.throws(() => assertNoConversationLogs({ nested: [{ messages: [] }] }), (error) => error.code === 'forbidden_field')
  assert.throws(() => assertNoConversationLogs({ summary: 'x'.repeat(2001) }), (error) => error.code === 'text_too_long')
  assert.throws(() => assertNoConversationLogs({ summary: Array.from({ length: 50 }, () => 'line').join('\n') }), (error) => error.code === 'too_many_lines')
  assert.deepEqual(assertNoConversationLogs({ summary: 'short', metrics: { tests: 3 } }), { summary: 'short', metrics: { tests: 3 } })
})

test('reports redact credential-looking strings and stay bounded', () => {
  const source = 'token sbp_' + 'a'.repeat(24) + ' and ghp_' + 'b'.repeat(24) + ' and Bearer abcdefghijklmnop'
  const redacted = redactSecrets(source)
  assert.ok(!redacted.includes('sbp_'))
  assert.ok(!redacted.includes('ghp_'))
  assert.ok(!redacted.includes('abcdefghijklmnop'))
  assert.match(redacted, /\[REDACTED\]/)

  const report = buildWorkReport({
    round: 'r01',
    state: 'done',
    summary: 'x'.repeat(900),
    evidence: ['tests: 12 passed'],
    metrics: { tests_passed: 12, pass: true, ignored: 'string' },
  })
  assert.equal(report.summary.length, 500)
  assert.deepEqual(report.metrics, { tests_passed: 12, pass: true })
  assert.equal(report.evidence[0], 'tests: 12 passed')
  assert.throws(() => buildWorkReport({ round: '', state: 'done', summary: '' }), (error) => error instanceof ReportPolicyError)
})
