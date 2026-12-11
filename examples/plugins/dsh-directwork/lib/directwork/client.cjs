'use strict'

/**
 * Dependency-free Node client for a *loopback* directwork-node.
 *
 * Safety contract (DECISIONS D1/D2/D8):
 *  - only http(s) to a loopback host is accepted; there is no production URL
 *  - no Supabase token and no Supabase code lives here
 *  - the optional per-install client token is forwarded as a Bearer header;
 *    the current local node does not require it (R01-B §1.3), it is kept for
 *    forward compatibility and to bind the plugin's own surface
 *
 * The client speaks only the local node's documented HTTP API:
 *   GET  /v1/node/status
 *   POST /v1/work                       (dispatch_id idempotency)
 *   GET  /v1/work/{id}                  (+ /events)
 *   POST /v1/work/{id}/cancel|retry
 *   POST /v1/script                     (X-DirectWork-Request-ID / -Node)
 *   GET  /v1/script/{request_id}         (+ /log)
 */

const { classifyError, parseRetryAfter } = require('./protocol.cjs')

const DEFAULT_BASE_URL = 'http://127.0.0.1:8787'
const DEFAULT_NODE_KEY = 'DEBIAN'
const DEFAULT_TIMEOUT_MS = 10_000
const MAX_SCRIPT_BYTES = 256 * 1024
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

class DirectWorkClientError extends Error {
  constructor(message, { statusCode = 0, code = '', body = null, classification = null, cause } = {}) {
    super(message || 'DirectWork client error')
    this.name = 'DirectWorkClientError'
    this.statusCode = statusCode
    this.code = code
    this.body = body
    this.classification = classification
    if (cause !== undefined) this.cause = cause
  }
}

function isDirectWorkClientError(value) {
  return value instanceof DirectWorkClientError || (value !== null && typeof value === 'object' && value.name === 'DirectWorkClientError')
}

function normalizeBaseUrl(value) {
  const raw = String(value == null || value === '' ? DEFAULT_BASE_URL : value).trim()
  let url
  try {
    url = new URL(raw)
  } catch (err) {
    throw new DirectWorkClientError(`invalid DirectWork base URL: ${raw}`, { code: 'BASE_URL_INVALID', cause: err })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new DirectWorkClientError('DirectWork base URL must be http(s)', { code: 'BASE_URL_INVALID' })
  }
  if (url.username || url.password) {
    throw new DirectWorkClientError('DirectWork base URL must not embed credentials', { code: 'BASE_URL_INVALID' })
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw new DirectWorkClientError(`refusing non-loopback DirectWork URL ${url.origin}; the plugin only talks to a local node`, { code: 'BASE_URL_NOT_LOOPBACK' })
  }
  if (url.search || url.hash) {
    throw new DirectWorkClientError('DirectWork base URL must not contain a query or fragment', { code: 'BASE_URL_INVALID' })
  }
  const path = url.pathname.replace(/\/+$/, '')
  if (path !== '') {
    throw new DirectWorkClientError('DirectWork base URL must not contain a path', { code: 'BASE_URL_INVALID' })
  }
  if (!url.port) url.port = '8787'
  return url.origin
}

function normalizeNodeKey(value) {
  const node = String(value == null || value === '' ? DEFAULT_NODE_KEY : value).trim().toUpperCase()
  if (!/^[A-Z0-9][A-Z0-9._-]{0,252}$/.test(node)) {
    throw new DirectWorkClientError(`invalid DirectWork node key: ${JSON.stringify(value)}`, { code: 'NODE_KEY_INVALID' })
  }
  return node
}

function assertNonEmptyString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new DirectWorkClientError(`${field} is required`, { code: 'REQUEST_INVALID' })
  }
  return value
}

function assertSingleLineCommand(value) {
  assertNonEmptyString(value, 'script')
  if (value.includes('\u0000')) {
    throw new DirectWorkClientError('script must not contain NUL', { code: 'REQUEST_INVALID' })
  }
  if (value.includes('\n') || value.includes('\r')) {
    throw new DirectWorkClientError('script must be a single line', { code: 'REQUEST_INVALID' })
  }
  return value
}

class DirectWorkClient {
  constructor({ baseUrl = DEFAULT_BASE_URL, nodeKey = DEFAULT_NODE_KEY, token = '', timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl } = {}) {
    this.baseUrl = normalizeBaseUrl(baseUrl)
    this.nodeKey = normalizeNodeKey(nodeKey)
    this.token = token ? String(token) : ''
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new DirectWorkClientError('timeoutMs must be a positive integer', { code: 'CONFIG_INVALID' })
    }
    this.timeoutMs = timeoutMs
    const fetchFn = fetchImpl || globalThis.fetch
    if (typeof fetchFn !== 'function') {
      throw new DirectWorkClientError('this Node.js has no fetch; pass fetchImpl', { code: 'CONFIG_INVALID' })
    }
    this._fetch = fetchFn
  }

  _url(path) {
    return this.baseUrl + (path.startsWith('/') ? path : '/' + path)
  }

  _headers(extra = {}) {
    const headers = { Accept: 'application/json', ...extra }
    if (this.token) headers.Authorization = `Bearer ${this.token}`
    return headers
  }

  async _request(method, path, { json, text, contentType, headers = {}, timeoutMs, idempotent = true, requestSent = true } = {}) {
    const url = this._url(path)
    const init = { method, headers: this._headers(headers), signal: AbortSignal.timeout(timeoutMs || this.timeoutMs) }
    if (json !== undefined) {
      init.headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(json)
    } else if (text !== undefined) {
      init.headers['Content-Type'] = contentType || 'text/plain; charset=utf-8'
      init.body = text
    }
    let response
    try {
      response = await this._fetch(url, init)
    } catch (err) {
      const code = (err && err.cause && err.cause.code) || (err && err.code) || (err && err.name) || 'NETWORK_ERROR'
      const classification = classifyError({ method, statusCode: 0, code, requestSent, idempotent })
      throw new DirectWorkClientError(`DirectWork request failed: ${err && err.message ? err.message : String(err)}`, {
        code,
        classification,
        cause: err,
      })
    }
    const raw = await response.text()
    let body = raw
    let parsed = null
    const type = response.headers.get('content-type') || ''
    if (raw !== '' && (type.includes('application/json') || /^\s*[[{]/.test(raw))) {
      try {
        parsed = JSON.parse(raw)
        body = parsed
      } catch (_) {
        /* keep raw text */
      }
    }
    const out = { status: response.status, ok: response.ok, headers: response.headers, body, text: raw, json: parsed }
    if (!response.ok) {
      const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'))
      const classification = classifyError({ method, statusCode: response.status, code: `HTTP_${response.status}`, retryAfterMs, responseBody: body, idempotent })
      const detail = parsed && (parsed.error || parsed.message) ? parsed.error || parsed.message : raw.slice(0, 300)
      throw new DirectWorkClientError(`DirectWork ${method} ${path} -> ${response.status}: ${detail}`, {
        statusCode: response.status,
        code: `HTTP_${response.status}`,
        body,
        classification,
      })
    }
    return out
  }

  async nodeStatus() {
    const res = await this._request('GET', '/v1/node/status')
    return res.body
  }

  /**
   * Submit a shell command to the local durable work queue.
   * The dispatch id is the idempotency key: identical payload replays the same
   * Work, a different payload for the same id is a 409 conflict.
   */
  async submit({ dispatchId, script, cwd, timeoutSec }) {
    assertNonEmptyString(dispatchId, 'dispatchId')
    assertSingleLineCommand(script)
    assertNonEmptyString(cwd, 'cwd')
    const timeout = timeoutSec == null ? 3600 : timeoutSec
    if (!Number.isInteger(timeout) || timeout <= 0) {
      throw new DirectWorkClientError('timeoutSec must be a positive integer', { code: 'REQUEST_INVALID' })
    }
    const res = await this._request('POST', '/v1/work', {
      json: { dispatch_id: dispatchId, command: script, cwd, timeout_sec: timeout },
    })
    return res.body
  }

  async listWork({ limit = 100 } = {}) {
    const res = await this._request('GET', `/v1/work?limit=${encodeURIComponent(limit)}`)
    return res.body
  }

  async getWork(id) {
    assertNonEmptyString(id, 'work id')
    const res = await this._request('GET', `/v1/work/${encodeURIComponent(id)}`)
    return res.body
  }

  async events(id) {
    assertNonEmptyString(id, 'work id')
    const res = await this._request('GET', `/v1/work/${encodeURIComponent(id)}/events`)
    return res.json && Array.isArray(res.json.events) ? res.json.events : res.body
  }

  async cancel(id) {
    assertNonEmptyString(id, 'work id')
    const res = await this._request('POST', `/v1/work/${encodeURIComponent(id)}/cancel`)
    return res.body
  }

  async retry(id) {
    assertNonEmptyString(id, 'work id')
    const res = await this._request('POST', `/v1/work/${encodeURIComponent(id)}/retry`)
    return res.body
  }

  /**
   * Send a canonical .dw script to the local script ingress.
   * requestId is the DirectWork task request_id and is the idempotency key.
   */
  async script(requestId, body, { nodeKey, timeoutMs } = {}) {
    assertNonEmptyString(requestId, 'requestId')
    if (requestId.length < 8 || requestId.length > 96) {
      throw new DirectWorkClientError('requestId must be 8..96 characters', { code: 'REQUEST_INVALID' })
    }
    if (typeof body !== 'string' || body.trim() === '') {
      throw new DirectWorkClientError('script body is required', { code: 'REQUEST_INVALID' })
    }
    if (Buffer.byteLength(body, 'utf8') > MAX_SCRIPT_BYTES) {
      throw new DirectWorkClientError(`script body exceeds ${MAX_SCRIPT_BYTES} bytes`, { code: 'REQUEST_INVALID' })
    }
    const node = normalizeNodeKey(nodeKey || this.nodeKey)
    const res = await this._request('POST', '/v1/script', {
      text: body,
      contentType: 'text/plain; charset=utf-8',
      headers: { 'X-DirectWork-Request-ID': requestId, 'X-DirectWork-Node': node },
      timeoutMs,
    })
    return res.body
  }

  async scriptResult(requestId) {
    assertNonEmptyString(requestId, 'requestId')
    const res = await this._request('GET', `/v1/script/${encodeURIComponent(requestId)}`)
    return res.body
  }

  async scriptLog(requestId) {
    assertNonEmptyString(requestId, 'requestId')
    const res = await this._request('GET', `/v1/script/${encodeURIComponent(requestId)}/log`)
    return res.text
  }
}

module.exports = {
  DEFAULT_BASE_URL,
  DEFAULT_NODE_KEY,
  DEFAULT_TIMEOUT_MS,
  DirectWorkClient,
  DirectWorkClientError,
  isDirectWorkClientError,
  normalizeBaseUrl,
  normalizeNodeKey,
}

// ---------------------------------------------------------------------------
// Shared-queue client (Supabase / durable queue authority)
// ---------------------------------------------------------------------------

const { QUEUE_RPC_DEFAULTS, QUEUE_OPERATIONS, normalizeQueueTask, redactSecret } = require('./protocol.cjs')

/**
 * Worker-side queue client. Every method is a thin, validated call over an
 * injected transport (`transport.call(procedure, params)`), so the same code
 * runs against Supabase RPC, a relay or an in-memory test double.
 *
 * Credentials/base URL are never defaulted here: create the transport with
 * explicit configuration (env vars are read by the caller, never baked in).
 */
class DirectWorkQueueClient {
  constructor({ transport, node, workerId, leaseMs = 60_000, rpcNames = {} } = {}) {
    if (!transport || typeof transport.call !== 'function') {
      throw new DirectWorkClientError('transport with call(procedure, params) is required', { code: 'CONFIG_INVALID' })
    }
    this.transport = transport
    this.node = normalizeNodeKey(node)
    this.workerId = workerId ? assertNonEmptyString(workerId, 'workerId') : `${this.node.toLowerCase()}-${process.pid}`
    if (!Number.isInteger(leaseMs) || leaseMs <= 0) {
      throw new DirectWorkClientError('leaseMs must be a positive integer', { code: 'CONFIG_INVALID' })
    }
    this.leaseMs = leaseMs
    this.rpcNames = { ...QUEUE_RPC_DEFAULTS, ...rpcNames }
    for (const op of QUEUE_OPERATIONS) {
      if (this.rpcNames[op] != null && (typeof this.rpcNames[op] !== 'string' || this.rpcNames[op].trim() === '')) {
        throw new DirectWorkClientError(`rpcNames.${op} must be a non-empty string or null`, { code: 'CONFIG_INVALID' })
      }
    }
  }

  _rpcName(op) {
    const name = this.rpcNames[op]
    if (!name) {
      throw new DirectWorkClientError(`no RPC configured for queue operation ${op}; pass rpcNames.${op} explicitly (server RPC is not verified)`, { code: 'RPC_UNCONFIGURED' })
    }
    return name
  }

  async _call(op, params) {
    const procedure = this._rpcName(op)
    try {
      return await this.transport.call(procedure, params)
    } catch (err) {
      if (isDirectWorkClientError(err)) throw err
      throw new DirectWorkClientError(`queue ${op} (${procedure}) failed: ${redactSecret(err && err.message ? err.message : err)}`, { code: 'QUEUE_CALL_FAILED', cause: err })
    }
  }

  /** Announce this worker/node to the queue authority. */
  async register({ capabilities = [], slots = 1, metadata = {} } = {}) {
    return this._call('register', { p_node: this.node, p_worker_id: this.workerId, p_capabilities: capabilities, p_slots: slots, p_lease_ms: this.leaseMs, p_metadata: metadata })
  }

  /** Claim up to `limit` published tasks for this node (DB enforces SKIP LOCKED). */
  async claim(limit = 1) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 4) {
      throw new DirectWorkClientError('claim limit must be 1..4 (DirectWork DB caps a node at 4 slots)', { code: 'REQUEST_INVALID' })
    }
    const raw = await this._call('claim', { p_node: this.node, p_limit: limit })
    const rows = Array.isArray(raw) ? raw : raw && Array.isArray(raw.tasks) ? raw.tasks : raw ? [raw] : []
    return rows.map(normalizeQueueTask)
  }

  /** Extend the lease of a claimed task. */
  async renew(task, leaseMs = this.leaseMs) {
    const t = normalizeQueueTask(task)
    if (!Number.isInteger(leaseMs) || leaseMs <= 0) throw new DirectWorkClientError('leaseMs must be a positive integer', { code: 'REQUEST_INVALID' })
    return this._call('renew', { p_request_id: t.requestId, p_node: this.node, p_lease_ms: leaseMs })
  }

  /** Publish a progress step (non-terminal). */
  async progress(task, { status = 'running', checkpoint = '', message = '', payload = {} } = {}) {
    const t = normalizeQueueTask(task)
    return this._call('progress', { p_request_id: t.requestId, p_status: status, p_checkpoint: checkpoint, p_message: message, p_payload: payload })
  }

  /** Finish a task successfully with a durable result. */
  async complete(task, result = {}) {
    const t = normalizeQueueTask(task)
    return this._call('complete', { p_request_id: t.requestId, p_node: this.node, p_status: 'succeeded', p_checkpoint: 'TERMINAL', p_result: result })
  }

  /** Finish a task as failed. Never claims a retry succeeded. */
  async fail(task, { error = '', checkpoint = 'FAILED', exitCode = null } = {}) {
    const t = normalizeQueueTask(task)
    return this._call('fail', { p_request_id: t.requestId, p_node: this.node, p_status: 'failed', p_checkpoint: checkpoint, p_error: redactSecret(error), p_exit_code: exitCode })
  }

  /** Worker liveness / slot pulse (the DB records the poll heartbeat). */
  async heartbeat({ slots = 1, busy = 0, generation = '' } = {}) {
    return this._call('heartbeat', { p_node: this.node, p_worker_id: this.workerId, p_slots: slots, p_busy: busy, p_generation: generation })
  }
}

/** Supabase PostgREST RPC transport. url and apiKey are required at call time. */
function createSupabaseRpcTransport({ url, apiKey, fetchImpl, rpcPath = '/rest/v1/rpc/', timeoutMs = 15_000 } = {}) {
  if (!url || !apiKey) throw new DirectWorkClientError('Supabase url and apiKey are required', { code: 'CONFIG_INVALID' })
  const base = String(url).replace(/\/+$/, '')
  const fetchFn = fetchImpl || globalThis.fetch
  if (typeof fetchFn !== 'function') throw new DirectWorkClientError('this Node.js has no fetch; pass fetchImpl', { code: 'CONFIG_INVALID' })
  return {
    async call(procedure, params) {
      if (typeof procedure !== 'string' || !/^[a-z_][a-z0-9_]{0,80}$/.test(procedure)) {
        throw new DirectWorkClientError('invalid RPC procedure name', { code: 'REQUEST_INVALID' })
      }
      const res = await fetchFn(base + rpcPath + procedure, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', apikey: apiKey, Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(params || {}),
        signal: AbortSignal.timeout(timeoutMs),
      })
      const text = await res.text()
      let body = text
      try { body = text ? JSON.parse(text) : null } catch (_) { /* keep text */ }
      if (!res.ok) {
        const detail = body && (body.message || body.error || body.hint) ? body.message || body.error || body.hint : String(text).slice(0, 200)
        throw new DirectWorkClientError(`Supabase RPC ${procedure} -> ${res.status}: ${redactSecret(detail)}`, { statusCode: res.status, code: `HTTP_${res.status}`, body })
      }
      return body
    },
  }
}

/** In-memory transport for tests; records calls and replays canned results. */
function createMemoryQueueTransport(results = {}) {
  const calls = []
  return {
    calls,
    async call(procedure, params) {
      calls.push({ procedure, params })
      const value = results[procedure]
      if (typeof value === 'function') return value(params, calls.length)
      if (value instanceof Error) throw value
      return value === undefined ? { ok: true } : value
    },
  }
}

Object.assign(module.exports, {
  DirectWorkQueueClient,
  createSupabaseRpcTransport,
  createMemoryQueueTransport,
})
