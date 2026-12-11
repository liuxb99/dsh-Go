'use strict'

/**
 * DirectWork protocol layer for the dsh-directwork plugin.
 *
 * This module is dependency-free and holds the *semantics* of the integration:
 *  - canonical dispatch metadata and its stable dispatch_id
 *  - metadata line encoding/decoding on the DirectWork task text
 *  - DirectWork state -> plugin state mapping
 *  - error classification (including "uncertain attempt, never blind retry")
 *
 * It deliberately contains no HTTP and no Supabase code; see client.js.
 * CommonJS is used because the plugin package has no package.json yet
 * ("type" is decided by F); see docs/rounds/R02-B.md open issues.
 */

const crypto = require('node:crypto')

const PROTOCOL_VERSION = 'dsh.directwork.protocol.v1'
const METADATA_SCHEMA = 'dsh.directwork.dispatch.v1'
const METADATA_PREFIX = 'DSH-META v1 '

const DISPATCH_FIELDS = Object.freeze([
  'projectId',
  'agentId',
  'roundId',
  'attempt',
  'baseSha',
  'branch',
  'worktree',
])

const PLUGIN_STATES = Object.freeze([
  'queued',
  'claimed',
  'starting',
  'running',
  'reporting',
  'succeeded',
  'failed',
  'failed_uncertain',
  'cancelled',
  'unknown',
])

const DIRECTWORK_STATES = Object.freeze([
  'published',
  'claimed',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
])

class ProtocolError extends Error {
  constructor(code, message, details) {
    super(message || code)
    this.name = 'ProtocolError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
const SHA_PATTERN = /^[0-9a-fA-F]{7,40}$/
const BRANCH_FORBIDDEN = /[\s~^:?*[\\\x00-\x1f]/

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function requireString(value, field, { max = 1024, pattern } = {}) {
  if (typeof value !== 'string') {
    throw new ProtocolError('FIELD_INVALID', `${field} must be a string`, { field, value })
  }
  const trimmed = value.trim()
  if (trimmed === '') {
    throw new ProtocolError('FIELD_MISSING', `${field} is required`, { field })
  }
  if (trimmed.length > max) {
    throw new ProtocolError('FIELD_INVALID', `${field} exceeds ${max} characters`, { field, length: trimmed.length })
  }
  if (/[\x00-\x1f]/.test(trimmed)) {
    throw new ProtocolError('FIELD_INVALID', `${field} contains control characters`, { field })
  }
  if (pattern && !pattern.test(trimmed)) {
    throw new ProtocolError('FIELD_INVALID', `${field} has an invalid format`, { field, value: trimmed })
  }
  return trimmed
}

function requireIdentifier(value, field) {
  return requireString(value, field, { max: 96, pattern: ID_PATTERN })
}

function requireBranch(value) {
  const branch = requireString(value, 'branch', { max: 255 })
  if (
    branch.startsWith('-') ||
    branch.endsWith('/') ||
    branch.endsWith('.') ||
    branch.includes('..') ||
    branch.includes('@{') ||
    branch.includes('//') ||
    BRANCH_FORBIDDEN.test(branch)
  ) {
    throw new ProtocolError('FIELD_INVALID', 'branch is not a valid git ref name', { field: 'branch', value: branch })
  }
  return branch
}

function requireWorktree(value) {
  const worktree = requireString(value, 'worktree', { max: 1024 })
  const absolute = worktree.startsWith('/') || /^[A-Za-z]:[\\/]/.test(worktree) || worktree.startsWith('\\\\')
  if (!absolute) {
    throw new ProtocolError('FIELD_INVALID', 'worktree must be an absolute path', { field: 'worktree', value: worktree })
  }
  return worktree
}

function requireAttempt(value) {
  const attempt = typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : value
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > 1_000_000) {
    throw new ProtocolError('FIELD_INVALID', 'attempt must be a positive integer', { field: 'attempt', value })
  }
  return attempt
}

/**
 * Validate and normalize the canonical dispatch metadata.
 * D6: a task without project metadata is rejected, never guessed.
 */
function normalizeDispatchMetadata(input) {
  if (!isPlainObject(input)) {
    throw new ProtocolError('METADATA_INVALID', 'dispatch metadata must be an object')
  }
  for (const field of DISPATCH_FIELDS) {
    if (!(field in input)) {
      throw new ProtocolError('METADATA_MISSING', `dispatch metadata is missing ${field}`, { field })
    }
  }
  const value = {
    projectId: requireIdentifier(input.projectId, 'projectId'),
    agentId: requireIdentifier(input.agentId, 'agentId'),
    roundId: requireIdentifier(input.roundId, 'roundId'),
    attempt: requireAttempt(input.attempt),
    baseSha: requireString(input.baseSha, 'baseSha', { max: 40, pattern: SHA_PATTERN }).toLowerCase(),
    branch: requireBranch(input.branch),
    worktree: requireWorktree(input.worktree),
  }
  return Object.freeze(value)
}

/**
 * Deterministic JSON: object keys sorted recursively, arrays keep order.
 * Throws on values that cannot be represented (undefined, functions, NaN...).
 */
function canonicalJSON(value) {
  return JSON.stringify(canonicalize(value))
}

function canonicalize(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new ProtocolError('CANONICAL_INVALID', 'non-finite number')
    return value
  }
  if (Array.isArray(value)) return value.map(canonicalize)
  if (isPlainObject(value)) {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue
      out[key] = canonicalize(value[key])
    }
    return out
  }
  throw new ProtocolError('CANONICAL_INVALID', `cannot canonicalize ${typeof value}`)
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex')
}

function slug(value, max = 24) {
  const out = String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return (out || 'x').slice(0, max).replace(/-+$/g, '')
}

/** Full SHA-256 of the canonical metadata; the identity behind dispatch_id. */
function dispatchDigest(input) {
  return sha256Hex(canonicalJSON(normalizeDispatchMetadata(input)))
}

/**
 * Stable dispatch_id derived only from the canonical fields:
 *   dsh-<project>-r<round>-a<attempt>-<16 hex of sha256>
 * Re-submitting identical metadata yields the identical id; changing any
 * canonical field yields a different id.
 */
function deriveDispatchId(input) {
  const meta = normalizeDispatchMetadata(input)
  const digest = sha256Hex(canonicalJSON(meta))
  return `dsh-${slug(meta.projectId)}-${slug(meta.roundId, 16)}-a${meta.attempt}-${digest.slice(0, 16)}`
}

/** Single-line carrier for the metadata inside the DirectWork task text. */
function encodeMetadataLine(input) {
  const meta = normalizeDispatchMetadata(input)
  return METADATA_PREFIX + canonicalJSON(meta)
}

/**
 * Find the last DSH-META line in a task text.
 * Returns null when absent (caller decides); decodeMetadataLine throws.
 */
function tryDecodeMetadataLine(text) {
  if (typeof text !== 'string' || text === '') return null
  let found = null
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith(METADATA_PREFIX)) continue
    const payload = line.slice(METADATA_PREFIX.length)
    let parsed
    try {
      parsed = JSON.parse(payload)
    } catch (err) {
      throw new ProtocolError('METADATA_INVALID', 'DSH-META line is not valid JSON', { error: err.message })
    }
    found = normalizeDispatchMetadata(parsed)
  }
  return found
}

function decodeMetadataLine(text) {
  const meta = tryDecodeMetadataLine(text)
  if (meta === null) {
    throw new ProtocolError('METADATA_MISSING', 'task text carries no DSH-META line; refusing to guess project identity')
  }
  return meta
}

const STARTING_CHECKPOINTS = new Set([
  'CLAIMED',
  'STARTED',
  'DISPATCH_START',
  'INGRESS_RESPONSE',
  'ACCEPTED',
])
const RUNNING_CHECKPOINTS = new Set(['SCRIPT_RUNNING', 'FOLLOW_ERROR', 'LOCAL_JOB_RUNNING'])
const REPORTING_CHECKPOINTS = new Set(['TERMINAL_PERSIST'])
const UNCERTAIN_CHECKPOINTS = new Set([
  'ORPHANED',
  'STALE',
  'DISPATCH_UNCONFIRMED',
  'DISPATCH_FAILED',
  'TERMINAL_PERSIST_ERROR',
])

/**
 * Map a DirectWork task (status + checkpoint) to the plugin state.
 * opts: { exitCode, hasResult, hasReceipt }
 * Never reports `succeeded` as done when the evidence is missing.
 */
function mapDirectWorkStatus(status, checkpoint, opts = {}) {
  const dwStatus = String(status || '').toLowerCase()
  const cp = checkpoint == null ? '' : String(checkpoint).toUpperCase()
  const base = { directworkStatus: dwStatus, checkpoint: cp, pluginState: 'unknown', terminal: false, retryable: false, uncertain: false, evidenceComplete: false, reason: '' }

  if (dwStatus === 'published') {
    return { ...base, pluginState: 'queued', reason: cp === 'CLAIM_RECOVERED' ? 'requeued after orphaned claim' : 'waiting for claim' }
  }
  if (dwStatus === 'claimed') {
    return { ...base, pluginState: 'claimed', reason: 'claimed by a worker' }
  }
  if (dwStatus === 'running') {
    if (REPORTING_CHECKPOINTS.has(cp)) return { ...base, pluginState: 'reporting', reason: 'terminal step is being persisted' }
    if (RUNNING_CHECKPOINTS.has(cp)) return { ...base, pluginState: 'running', reason: 'script or local job running' }
    if (STARTING_CHECKPOINTS.has(cp) || cp === '') return { ...base, pluginState: 'starting', reason: 'dispatching or accepted' }
    return { ...base, pluginState: 'running', reason: `running at ${cp || 'unknown checkpoint'}` }
  }
  if (dwStatus === 'succeeded') {
    if (opts.hasResult === false) {
      return { ...base, pluginState: 'reporting', reason: 'succeeded without a durable result; evidence incomplete' }
    }
    return { ...base, pluginState: 'succeeded', terminal: true, evidenceComplete: opts.hasReceipt !== false, reason: 'terminal success' }
  }
  if (dwStatus === 'failed') {
    if (UNCERTAIN_CHECKPOINTS.has(cp)) {
      return { ...base, pluginState: 'failed_uncertain', terminal: true, retryable: false, uncertain: true, reason: `failed at ${cp}: attempt outcome is uncertain` }
    }
    const confirmedExit = Number.isInteger(opts.exitCode) && opts.exitCode > 0
    return { ...base, pluginState: 'failed', terminal: true, retryable: confirmedExit, uncertain: !confirmedExit, reason: confirmedExit ? 'failed with a confirmed exit code' : 'failed without a confirmed exit; treat as uncertain' }
  }
  if (dwStatus === 'cancelled' || dwStatus === 'timed_out') {
    return { ...base, pluginState: 'cancelled', terminal: true, reason: dwStatus }
  }
  return { ...base, reason: 'unknown DirectWork status' }
}

/**
 * Classify a DirectWork/HTTP error into an action policy.
 * input: { statusCode, code, message, method, requestSent, idempotent,
 *          dispatchUnconfirmed, retryAfterMs, responseBody }
 * Policy: 409 conflict -> reconcile by dispatch_id; 400 invalid -> fix;
 * 404 unknown -> reconcile on the owner node; 5xx/network -> retry only when
 * the request identity is idempotent; an uncertain attempt is never blind-retried.
 */
function classifyError(input = {}) {
  const status = Number(input.statusCode) || 0
  const method = String(input.method || 'GET').toUpperCase()
  const code = String(input.code || '')
  const requestSent = input.requestSent !== false
  const idempotent = input.idempotent !== false
  const retryAfterMs = Number.isFinite(input.retryAfterMs) ? Math.max(0, input.retryAfterMs) : undefined
  const result = (cls, extra) => ({ class: cls, retryable: false, blindRetryAllowed: false, uncertain: false, retryAfterMs, ...extra })

  if (input.dispatchUnconfirmed || code === 'DISPATCH_UNCONFIRMED') {
    return result('uncertain', { uncertain: true, action: 'recover-by-request-id', reason: 'dispatch acknowledgement was not confirmed' })
  }
  if (status === 409) {
    return result('conflict', { action: 'reconcile-by-dispatch-id', reason: 'dispatch_id is bound to a different payload' })
  }
  if (status === 400 || status === 422) {
    return result('invalid', { action: 'fix-request', reason: 'request was rejected as invalid' })
  }
  if (status === 404) {
    return result('unknown', { action: 'reconcile-by-dispatch-id-on-owner-node', reason: 'object is unknown to this node' })
  }
  if (status === 401 || status === 403) {
    return result('auth', { action: 'fix-credential', reason: 'authentication or authorization failed' })
  }
  if (status === 429) {
    return result('rate_limited', { retryable: true, blindRetryAllowed: idempotent, action: 'retry-with-backoff', reason: 'rate limited' })
  }
  if (status >= 500 && status <= 599) {
    return result('retryable', { retryable: true, blindRetryAllowed: idempotent, action: 'retry-with-backoff', reason: `server error ${status}` })
  }
  if (status === 0) {
    if (method === 'POST' && requestSent && !idempotent) {
      return result('uncertain', { uncertain: true, action: 'recover-by-request-id', reason: 'network error after an non-idempotent request was sent' })
    }
    if (method === 'POST' && requestSent && idempotent) {
      return result('uncertain', { retryable: true, blindRetryAllowed: false, uncertain: true, action: 'recover-by-request-id', reason: 'network error after a request with identity; recover before retrying' })
    }
    return result('retryable', { retryable: true, blindRetryAllowed: true, action: 'retry-with-backoff', reason: 'connection error before the request was sent' })
  }
  return result('fatal', { action: 'stop', reason: `unexpected status ${status}` })
}

function parseRetryAfter(value, now = Date.now()) {
  if (value == null || value === '') return undefined
  const raw = String(value).trim()
  if (/^[0-9]+$/.test(raw)) return Number(raw) * 1000
  const when = Date.parse(raw)
  if (Number.isNaN(when)) return undefined
  return Math.max(0, when - now)
}

module.exports = {
  PROTOCOL_VERSION,
  METADATA_SCHEMA,
  METADATA_PREFIX,
  DISPATCH_FIELDS,
  PLUGIN_STATES,
  DIRECTWORK_STATES,
  ProtocolError,
  normalizeDispatchMetadata,
  canonicalJSON,
  sha256Hex,
  dispatchDigest,
  deriveDispatchId,
  encodeMetadataLine,
  tryDecodeMetadataLine,
  decodeMetadataLine,
  mapDirectWorkStatus,
  classifyError,
  parseRetryAfter,
}

// ---------------------------------------------------------------------------
// Queue protocol (Supabase/shared-queue path)
// ---------------------------------------------------------------------------

/**
 * RPC names used by the queue client. Only the first two are evidenced in the
 * DirectWork source (`directwork_task_claim_batch`, `directwork_task_step_batch`
 * and the poll heartbeat `directwork_worker_poll_pulse`); the rest have no
 * verified server-side RPC yet and must be configured explicitly. Nothing here
 * is a credential.
 */
const QUEUE_RPC_DEFAULTS = Object.freeze({
  claim: 'directwork_task_claim_batch',
  progress: 'directwork_task_step_batch',
  heartbeat: 'directwork_worker_poll_pulse',
  register: null,
  renew: null,
  complete: null,
  fail: null,
})

const QUEUE_OPERATIONS = Object.freeze(['register', 'claim', 'renew', 'progress', 'complete', 'fail', 'heartbeat'])

/** Mask anything that looks like a bearer token / PAT / JWT before logging. */
function redactSecret(value) {
  if (value == null) return value
  return String(value)
    .replace(/sbp_[A-Za-z0-9_-]{8,}/g, 'sbp_<redacted>')
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '<jwt redacted>')
    .replace(/(postgres(?:ql)?:\/\/[^:\s]+):[^@\s]+@/g, '$1:<redacted>@')
}

/** Normalize a DirectWork queue row/task without trusting missing fields. */
function normalizeQueueTask(input) {
  if (!isPlainObject(input)) throw new ProtocolError('TASK_INVALID', 'queue task must be an object')
  const requestId = requireString(input.request_id || input.requestId, 'request_id', { max: 96 })
  const workId = input.work_id || input.workId ? requireString(input.work_id || input.workId, 'work_id', { max: 128 }) : undefined
  const node = input.node ? requireIdentifier(input.node, 'node') : undefined
  const status = input.status ? requireString(input.status, 'status', { max: 40 }) : 'published'
  return Object.freeze({ requestId, workId, node, status, checkpoint: input.checkpoint == null ? '' : String(input.checkpoint), dwText: typeof input.dw_text === 'string' ? input.dw_text : undefined, raw: input })
}

module.exports.QUEUE_RPC_DEFAULTS = QUEUE_RPC_DEFAULTS
module.exports.QUEUE_OPERATIONS = QUEUE_OPERATIONS
module.exports.redactSecret = redactSecret
module.exports.normalizeQueueTask = normalizeQueueTask
