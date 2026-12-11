// R02-F: integration test against the fake DirectWork node.
// Proves the documented protocol behaviours the plugin will rely on:
// admission, dispatch_id idempotency/conflict, lifecycle reads, cancel.
// The plugin-side client (lib/directwork/client.js, owner B) is not merged yet,
// so this test exercises the server contract, not the plugin worker loop.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFakeDirectWork } from './fake-directwork.mjs'

async function withServer(fn) {
  const fake = createFakeDirectWork()
  const baseUrl = await fake.start()
  try {
    return await fn({ baseUrl, fake })
  } finally {
    await fake.close()
  }
}

const submit = (baseUrl, body) => fetch(`${baseUrl}/v1/work`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

test('node status and work admission follow the documented shapes', async () => {
  await withServer(async ({ baseUrl }) => {
    const status = await (await fetch(`${baseUrl}/v1/node/status`)).json()
    assert.equal(status.online, true)
    assert.equal(typeof status.max_workers, 'number')

    const res = await submit(baseUrl, { dispatch_id: 'd-1', prompt: 'hello' })
    assert.equal(res.status, 202)
    const work = await res.json()
    assert.equal(work.status, 'pending')
    assert.equal(work.dispatch_id, 'd-1')
    assert.match(work.id, /^work-/)

    const listed = await (await fetch(`${baseUrl}/v1/work?limit=10`)).json()
    assert.equal(listed.works.length, 1)
    const events = await (await fetch(`${baseUrl}/v1/work/${work.id}/events`)).json()
    assert.equal(events.events[0].type, 'submitted')
  })
})

test('dispatch_id is idempotent for the same payload and a 409 conflict otherwise', async () => {
  await withServer(async ({ baseUrl }) => {
    const first = await (await submit(baseUrl, { dispatch_id: 'd-2', prompt: 'same' })).json()
    const replay = await submit(baseUrl, { dispatch_id: 'd-2', prompt: 'same' })
    assert.equal(replay.status, 202)
    assert.equal((await replay.json()).id, first.id)

    const conflict = await submit(baseUrl, { dispatch_id: 'd-2', prompt: 'different' })
    assert.equal(conflict.status, 409)
    assert.equal((await conflict.json()).error, 'dispatch conflict')
  })
})

test('cancel is only accepted for non-terminal work', async () => {
  await withServer(async ({ baseUrl, fake }) => {
    const work = await (await submit(baseUrl, { dispatch_id: 'd-3', prompt: 'cancel me' })).json()
    const ok = await fetch(`${baseUrl}/v1/work/${work.id}/cancel`, { method: 'POST' })
    assert.equal(ok.status, 200)
    assert.deepEqual(await ok.json(), { ok: true })
    assert.equal((await (await fetch(`${baseUrl}/v1/work/${work.id}`)).json()).status, 'cancelled')

    fake.transition(work.id, 'succeeded')
    const refused = await fetch(`${baseUrl}/v1/work/${work.id}/cancel`, { method: 'POST' })
    assert.equal(refused.status, 400)
  })
})

test('unknown routes are 404', async () => {
  await withServer(async ({ baseUrl }) => {
    const res = await fetch(`${baseUrl}/v1/not-a-route`)
    assert.equal(res.status, 404)
  })
})
