'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const {
  DISPATCH_FIELDS,
  ProtocolError,
  normalizeDispatchMetadata,
  canonicalJSON,
  dispatchDigest,
  deriveDispatchId,
  encodeMetadataLine,
  tryDecodeMetadataLine,
  decodeMetadataLine,
  mapDirectWorkStatus,
  classifyError,
  parseRetryAfter,
} = require('../../lib/directwork/protocol.cjs')

const BASE = Object.freeze({
  projectId: 'dsh-directwork',
  agentId: 'agent-b',
  roundId: 'R02',
  attempt: 1,
  baseSha: 'df9b859',
  branch: 'rd/b-directwork',
  worktree: '/root/workspace/dsh-directwork-wt/agent-b',
})

function meta(overrides = {}) {
  return { ...BASE, ...overrides }
}

function expectCode(fn, code) {
  assert.throws(fn, (err) => err instanceof ProtocolError && err.code === code)
}

test('normalizeDispatchMetadata accepts and freezes the canonical fields', () => {
  const value = normalizeDispatchMetadata(meta())
  assert.deepEqual(Object.keys(value).sort(), [...DISPATCH_FIELDS].sort())
  assert.equal(value.attempt, 1)
  assert.equal(value.baseSha, 'df9b859')
  assert.ok(Object.isFrozen(value))
})

test('normalizeDispatchMetadata normalizes attempt from a numeric string and baseSha case', () => {
  const value = normalizeDispatchMetadata(meta({ attempt: '3', baseSha: 'ABCDEF1' }))
  assert.equal(value.attempt, 3)
  assert.equal(value.baseSha, 'abcdef1')
})

test('normalizeDispatchMetadata rejects missing and invalid fields', () => {
  for (const field of DISPATCH_FIELDS) {
    const partial = meta()
    delete partial[field]
    expectCode(() => normalizeDispatchMetadata(partial), 'METADATA_MISSING')
  }
  expectCode(() => normalizeDispatchMetadata(meta({ attempt: 0 })), 'FIELD_INVALID')
  expectCode(() => normalizeDispatchMetadata(meta({ attempt: 1.5 })), 'FIELD_INVALID')
  expectCode(() => normalizeDispatchMetadata(meta({ baseSha: 'not-a-sha' })), 'FIELD_INVALID')
  expectCode(() => normalizeDispatchMetadata(meta({ branch: '-bad' })), 'FIELD_INVALID')
  expectCode(() => normalizeDispatchMetadata(meta({ branch: 'a..b' })), 'FIELD_INVALID')
  expectCode(() => normalizeDispatchMetadata(meta({ worktree: 'relative/path' })), 'FIELD_INVALID')
  expectCode(() => normalizeDispatchMetadata(meta({ projectId: 'bad id' })), 'FIELD_INVALID')
  expectCode(() => normalizeDispatchMetadata(null), 'METADATA_INVALID')
})

test('canonicalJSON is deterministic and key-sorted recursively', () => {
  const a = canonicalJSON({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: 3 } })
  const b = canonicalJSON({ a: { c: 3, d: [2, { y: 2, z: 1 }] }, b: 1 })
  assert.equal(a, b)
  assert.equal(a, '{"a":{"c":3,"d":[2,{"y":2,"z":1}]},"b":1}')
})

test('canonicalJSON drops undefined object members but rejects functions/NaN', () => {
  assert.equal(canonicalJSON({ x: undefined, y: 1 }), '{"y":1}')
  expectCode(() => canonicalJSON({ fn: () => 1 }), 'CANONICAL_INVALID')
  expectCode(() => canonicalJSON({ n: NaN }), 'CANONICAL_INVALID')
})

test('dispatchDigest and deriveDispatchId are stable and field-sensitive', () => {
  const digest = dispatchDigest(BASE)
  assert.match(digest, /^[0-9a-f]{64}$/)
  assert.equal(dispatchDigest(meta()), digest)

  const id = deriveDispatchId(BASE)
  assert.equal(deriveDispatchId(meta()), id)
  assert.match(id, /^dsh-dsh-directwork-r02-a1-[0-9a-f]{16}$/)

  const changes = {
    projectId: 'other-project',
    agentId: 'agent-c',
    roundId: 'R03',
    attempt: 2,
    baseSha: 'abcdef2',
    branch: 'rd/other',
    worktree: '/tmp/other',
  }
  for (const [field, value] of Object.entries(changes)) {
    const other = deriveDispatchId(meta({ [field]: value }))
    assert.notEqual(other, id, `changing ${field} must change dispatch_id`)
    assert.notEqual(dispatchDigest(meta({ [field]: value })), digest, `changing ${field} must change digest`)
  }
})

test('metadata line round-trips and missing metadata is never guessed', () => {
  const line = encodeMetadataLine(BASE)
  assert.match(line, /^DSH-META v1 \{/)
  assert.ok(!line.includes('\n'))
  assert.deepEqual(decodeMetadataLine(`some task text\n${line}\nmore`), normalizeDispatchMetadata(BASE))
  assert.equal(tryDecodeMetadataLine('no metadata here'), null)
  expectCode(() => decodeMetadataLine('no metadata here'), 'METADATA_MISSING')
  expectCode(() => tryDecodeMetadataLine('DSH-META v1 {not json'), 'METADATA_INVALID')
  // The last metadata line wins, deterministically.
  const second = encodeMetadataLine(meta({ attempt: 2 }))
  assert.equal(decodeMetadataLine(`${line}\n${second}`).attempt, 2)
})

test('mapDirectWorkStatus covers the documented lifecycle', () => {
  const cases = [
    ['published', null, 'queued', false],
    ['claimed', 'CLAIMED', 'claimed', false],
    ['running', 'STARTED', 'starting', false],
    ['running', 'DISPATCH_START', 'starting', false],
    ['running', 'INGRESS_RESPONSE', 'starting', false],
    ['running', 'ACCEPTED', 'starting', false],
    ['running', 'SCRIPT_RUNNING', 'running', false],
    ['running', 'TERMINAL_PERSIST', 'reporting', false],
    ['succeeded', 'TERMINAL', 'succeeded', true],
    ['failed', 'TERMINAL', 'failed', true],
    ['failed', 'STALE', 'failed_uncertain', true],
    ['failed', 'ORPHANED', 'failed_uncertain', true],
    ['failed', 'DISPATCH_UNCONFIRMED', 'failed_uncertain', true],
    ['cancelled', null, 'cancelled', true],
    ['timed_out', null, 'cancelled', true],
  ]
  for (const [status, checkpoint, state, terminal] of cases) {
    const out = mapDirectWorkStatus(status, checkpoint, { hasResult: true, exitCode: status === 'failed' ? 1 : undefined })
    assert.equal(out.pluginState, state, `${status}/${checkpoint}`)
    assert.equal(out.terminal, terminal, `${status}/${checkpoint}`)
  }
})

test('mapDirectWorkStatus never treats missing evidence as success and marks unconfirmed failure uncertain', () => {
  const noResult = mapDirectWorkStatus('succeeded', 'TERMINAL', { hasResult: false })
  assert.equal(noResult.pluginState, 'reporting')
  assert.equal(noResult.terminal, false)

  const noExit = mapDirectWorkStatus('failed', 'TERMINAL', {})
  assert.equal(noExit.pluginState, 'failed')
  assert.equal(noExit.uncertain, true)
  assert.equal(noExit.retryable, false)

  const confirmed = mapDirectWorkStatus('failed', 'TERMINAL', { exitCode: 2 })
  assert.equal(confirmed.retryable, true)
  assert.equal(confirmed.uncertain, false)

  assert.equal(mapDirectWorkStatus('weird', 'X').pluginState, 'unknown')
})

test('classifyError: 409 conflict, 400 invalid, 404 unknown', () => {
  assert.equal(classifyError({ statusCode: 409 }).class, 'conflict')
  assert.equal(classifyError({ statusCode: 409 }).blindRetryAllowed, false)
  assert.equal(classifyError({ statusCode: 409 }).action, 'reconcile-by-dispatch-id')
  assert.equal(classifyError({ statusCode: 400 }).class, 'invalid')
  assert.equal(classifyError({ statusCode: 422 }).class, 'invalid')
  assert.equal(classifyError({ statusCode: 404 }).class, 'unknown')
  assert.equal(classifyError({ statusCode: 404 }).action, 'reconcile-by-dispatch-id-on-owner-node')
})

test('classifyError: 5xx and 429 are retryable, retry-after is parsed', () => {
  const server = classifyError({ statusCode: 503, method: 'POST' })
  assert.equal(server.class, 'retryable')
  assert.equal(server.retryable, true)
  assert.equal(server.blindRetryAllowed, true)

  const limited = classifyError({ statusCode: 429, retryAfterMs: 2000 })
  assert.equal(limited.class, 'rate_limited')
  assert.equal(limited.retryAfterMs, 2000)

  assert.equal(parseRetryAfter('3'), 3000)
  assert.equal(parseRetryAfter(new Date(10000).toUTCString(), 4000), 6000)
  assert.equal(parseRetryAfter('nonsense'), undefined)
})

test('classifyError: an uncertain attempt is never blind-retried', () => {
  const unconfirmed = classifyError({ dispatchUnconfirmed: true, method: 'POST' })
  assert.equal(unconfirmed.class, 'uncertain')
  assert.equal(unconfirmed.uncertain, true)
  assert.equal(unconfirmed.blindRetryAllowed, false)
  assert.equal(unconfirmed.action, 'recover-by-request-id')

  const networkAfterSend = classifyError({ statusCode: 0, method: 'POST', requestSent: true, idempotent: true })
  assert.equal(networkAfterSend.class, 'uncertain')
  assert.equal(networkAfterSend.blindRetryAllowed, false)
  assert.equal(networkAfterSend.action, 'recover-by-request-id')

  const beforeSend = classifyError({ statusCode: 0, method: 'POST', requestSent: false })
  assert.equal(beforeSend.class, 'retryable')
  assert.equal(beforeSend.blindRetryAllowed, true)

  const nonIdempotent = classifyError({ statusCode: 0, method: 'POST', requestSent: true, idempotent: false })
  assert.equal(nonIdempotent.class, 'uncertain')

  assert.equal(classifyError({ statusCode: 401 }).class, 'auth')
  assert.equal(classifyError({ statusCode: 418 }).class, 'fatal')
})
