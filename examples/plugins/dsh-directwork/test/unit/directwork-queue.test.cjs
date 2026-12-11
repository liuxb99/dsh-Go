'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const {
  DirectWorkQueueClient,
  createMemoryQueueTransport,
  createSupabaseRpcTransport,
} = require('../../lib/directwork/client.cjs')
const { redactSecret } = require('../../lib/directwork/protocol.cjs')

const rpcNames = { register: 'q_register', renew: 'q_renew', complete: 'q_complete', fail: 'q_fail' }
const row = { request_id: 'req-00000001', work_id: 'dw-test-1', node: 'DEBIAN', status: 'published', dw_text: 'SCRIPT\n  task\n' }

test('claim maps rows and validates the 1..4 slot cap', async () => {
  const transport = createMemoryQueueTransport({ directwork_task_claim_batch: [row] })
  const q = new DirectWorkQueueClient({ transport, node: 'debian', rpcNames })
  const tasks = await q.claim(2)
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].requestId, 'req-00000001')
  assert.equal(transport.calls[0].procedure, 'directwork_task_claim_batch')
  assert.deepEqual(transport.calls[0].params, { p_node: 'DEBIAN', p_limit: 2 })
  await assert.rejects(() => q.claim(5), { code: 'REQUEST_INVALID' })
})

test('register/heartbeat/progress/complete/fail go through the configured RPC names', async () => {
  const transport = createMemoryQueueTransport()
  const q = new DirectWorkQueueClient({ transport, node: 'DEBIAN', workerId: 'w1', rpcNames })
  await q.register({ capabilities: ['script'], slots: 2 })
  await q.heartbeat({ slots: 2, busy: 1 })
  await q.progress(row, { checkpoint: 'SCRIPT_RUNNING', message: 'running' })
  await q.complete(row, { exit_code: 0 })
  await q.fail(row, { error: 'boom sbp_abcdefghijklmnopqrstuvwxyz', exitCode: 1 })
  const names = transport.calls.map((c) => c.procedure)
  assert.deepEqual(names, ['q_register', 'directwork_worker_poll_pulse', 'directwork_task_step_batch', 'q_complete', 'q_fail'])
  assert.match(transport.calls[4].params.p_error, /sbp_<redacted>/)
  assert.doesNotMatch(JSON.stringify(transport.calls), /sbp_abcdefghijklmnopqrstuvwxyz/)
})

test('unconfigured RPC fails closed instead of guessing a server procedure', async () => {
  const q = new DirectWorkQueueClient({ transport: createMemoryQueueTransport(), node: 'DEBIAN' })
  await assert.rejects(() => q.register(), { code: 'RPC_UNCONFIGURED' })
  await assert.rejects(() => q.complete(row), { code: 'RPC_UNCONFIGURED' })
})

test('supabase transport requires url and key and sends them as headers, not in the URL', async () => {
  assert.throws(() => createSupabaseRpcTransport({ url: 'https://x.supabase.co' }), { code: 'CONFIG_INVALID' })
  let seen
  const transport = createSupabaseRpcTransport({
    url: 'https://example.supabase.co/',
    apiKey: 'test-key-not-a-secret',
    fetchImpl: async (url, init) => { seen = { url, init }; return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }) },
  })
  const out = await transport.call('directwork_task_claim_batch', { p_node: 'DEBIAN' })
  assert.deepEqual(out, { ok: true })
  assert.equal(seen.url, 'https://example.supabase.co/rest/v1/rpc/directwork_task_claim_batch')
  assert.equal(seen.init.headers.apikey, 'test-key-not-a-secret')
  assert.equal(String(seen.url).includes('test-key-not-a-secret'), false)
})

test('redactSecret masks PATs, JWTs and postgres passwords', () => {
  const out = redactSecret('sbp_abcdefghijklmnopqrstuvwxyz eyJabcdefgh.abcdefghij.abcde postgresql://u:pw@h/db')
  assert.match(out, /sbp_<redacted>/)
  assert.match(out, /<jwt redacted>/)
  assert.match(out, /postgresql:\/\/u:<redacted>@h\/db/)
})
