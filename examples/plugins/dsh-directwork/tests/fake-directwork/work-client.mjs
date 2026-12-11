// DirectWork local work plane client (:8787) plus the state/idempotency
// mapping used by dsh-directwork.
//
// Shapes follow internal/api/server.go and internal/model/work.go. The
// client is loopback-only by default, like the existing
// deepseek-harness-directwork-plugin client.

import crypto from 'node:crypto'

export const TERMINAL_WORK_STATUSES = Object.freeze(['succeeded', 'failed', 'timed_out', 'cancelled'])
export const MAPPED_STATES = Object.freeze([
  'queued', 'assigned', 'executing', 'done', 'done_unverified',
  'failed_retryable', 'failed_uncertain', 'cancelled', 'unknown',
])

export class DirectWorkHttpError extends Error {
  constructor(result) {
    super(`DirectWork HTTP ${result.status}: ${result.statusText || ''} ${JSON.stringify(result.payload)}`.trim())
    this.name = 'DirectWorkHttpError'
    this.status = result.status
    this.result = result
  }
}

export class DispatchConflictError extends Error {
  constructor(message = 'dispatch_id is already bound to another or unverifiable request') {
    super(message)
    this.name = 'DispatchConflictError'
  }
}

function isLoopbackHostname(hostname) {
  const normalized = String(hostname).toLowerCase().replace(/^\[|\]$/g, '')
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1'
}

export function normalizeDirectWorkBaseUrl(value, allowNonLoopback = false) {
  const url = new URL(value)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`unsupported DirectWork URL protocol: ${url.protocol}`)
  if (!allowNonLoopback && !isLoopbackHostname(url.hostname)) throw new Error(`non-loopback DirectWork endpoint rejected: ${url.hostname}`)
  if (url.username || url.password) throw new Error('DirectWork baseUrl must not contain embedded credentials')
  if (url.pathname !== '/' || url.search || url.hash) throw new Error('DirectWork baseUrl must contain only scheme, host and optional port')
  return url.toString().replace(/\/$/, '')
}

function requireText(value, name) {
  const out = String(value ?? '').trim()
  if (!out) throw new Error(`${name} must not be empty`)
  return out
}

function compact(value) {
  const out = {}
  for (const [key, item] of Object.entries(value)) if (item !== undefined) out[key] = item
  return out
}

// Same canonical key idea as docs/baseline/DIRECTWORK-AUDIT.md §8.3: the
// logical task identity maps to one dispatch_id, so a re-submit is a replay.
export function makeDispatchId({ projectId, roundId, taskId, payloadSha256 }) {
  const digest = crypto.createHash('sha256')
    .update(JSON.stringify({ projectId, roundId, taskId, payloadSha256 }))
    .digest('hex')
  const slug = (value) => String(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24)
  return `dpg-${slug(projectId)}-r${slug(roundId)}-${slug(taskId)}-${digest.slice(0, 12)}`
}

export function mapWorkState(work, { receipt = null } = {}) {
  const status = work?.status
  if (status === 'pending') return 'queued'
  if (status === 'claimed') return 'assigned'
  if (status === 'running') return 'executing'
  if (status === 'succeeded') {
    const complete = receipt?.complete === true || receipt?.completion_status === 'EVIDENCE_COMPLETE'
    return complete ? 'done' : 'done_unverified'
  }
  if (status === 'failed') {
    // Retry admission in DirectWork requires a confirmed failed exit.
    return work.exit_code > 0 && work.started_at && work.finished_at ? 'failed_retryable' : 'failed_uncertain'
  }
  if (status === 'timed_out') return 'failed_uncertain'
  if (status === 'cancelled') return 'cancelled'
  return 'unknown'
}

export function retryDecision(work) {
  if (work?.status !== 'failed') return { allowed: false, reason: 'only a failed work can be retried' }
  if (!(work.exit_code > 0)) return { allowed: false, reason: 'prior attempt has no confirmed failed exit' }
  if (!work.started_at || !work.finished_at) return { allowed: false, reason: 'prior attempt has no confirmed timestamps' }
  return { allowed: true, reason: 'confirmed failed exit' }
}

export class DirectWorkClient {
  constructor(options = {}) {
    const { baseUrl = 'http://127.0.0.1:8787', requestTimeoutMs = 15000, allowNonLoopback = false, fetchImpl = globalThis.fetch } = options
    if (!(Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0)) throw new Error('requestTimeoutMs must be a positive finite number')
    if (typeof fetchImpl !== 'function') throw new Error('fetch implementation is required')
    this.baseUrl = normalizeDirectWorkBaseUrl(baseUrl, allowNonLoopback)
    this.requestTimeoutMs = requestTimeoutMs
    this.fetchImpl = fetchImpl
  }

  async request(path, options = {}) {
    if (!String(path).startsWith('/')) throw new Error(`DirectWork request path must be absolute: ${path}`)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('DirectWork request timeout')), this.requestTimeoutMs)
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: options.method ?? 'GET',
        headers: options.body === undefined ? undefined : { 'content-type': 'application/json' },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: controller.signal,
      })
      const text = await response.text()
      let payload = null
      if (text) { try { payload = JSON.parse(text) } catch { payload = text } }
      const result = { ok: response.ok, status: response.status, statusText: response.statusText, payload }
      if (!response.ok) throw new DirectWorkHttpError(result)
      return result
    } finally {
      clearTimeout(timer)
    }
  }

  nodeStatus() {
    return this.request('/v1/node/status')
  }

  async submitWork(spec) {
    const body = compact({
      dispatch_id: spec.dispatchId,
      case_id: spec.caseId,
      execution_contract: spec.executionContract,
      revision: spec.revision,
      project: spec.project,
      machine: spec.machine,
      command: spec.command,
      cwd: spec.cwd,
      workspace_root: spec.workspaceRoot,
      timeout_sec: spec.timeoutSec,
      env: spec.env,
    })
    try {
      const result = await this.request('/v1/work', { method: 'POST', body })
      return result.payload
    } catch (error) {
      if (error instanceof DirectWorkHttpError && error.status === 409) throw new DispatchConflictError()
      throw error
    }
  }

  getWork(workId) {
    return this.request(`/v1/work/${encodeURIComponent(requireText(workId, 'work_id'))}`).then((r) => r.payload)
  }

  events(workId) {
    return this.request(`/v1/work/${encodeURIComponent(requireText(workId, 'work_id'))}/events`).then((r) => r.payload)
  }

  artifacts(workId) {
    return this.request(`/v1/work/${encodeURIComponent(requireText(workId, 'work_id'))}/artifacts`).then((r) => r.payload)
  }

  cancel(workId) {
    return this.request(`/v1/work/${encodeURIComponent(requireText(workId, 'work_id'))}/cancel`, { method: 'POST' }).then((r) => r.payload)
  }

  retry(workId) {
    return this.request(`/v1/work/${encodeURIComponent(requireText(workId, 'work_id'))}/retry`, { method: 'POST' }).then((r) => r.payload)
  }

  receipt(localJobId) {
    return this.request(`/v1/local/jobs/${encodeURIComponent(requireText(localJobId, 'local_job_id'))}/receipt`).then((r) => r.payload)
  }

  async waitForTerminal(workId, { pollMs = 50, timeoutMs = 5000 } = {}) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const work = await this.getWork(workId)
      if (TERMINAL_WORK_STATUSES.includes(work.status)) return work
      if (Date.now() >= deadline) throw new Error(`waitForTerminal timeout for ${workId}`)
      await new Promise((resolve) => setTimeout(resolve, pollMs))
    }
  }
}
