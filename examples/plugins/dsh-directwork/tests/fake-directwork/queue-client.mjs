// DirectWork Supabase queue adapter.
//
// Transport is the same one DirectWork itself uses
// (internal/supabasetransport/consumer.go): the Supabase Management API
// `POST /v1/projects/{ref}/database/query` with an account access token, and
// SQL that calls the deployed RPCs. Keeping the SQL byte-compatible is the
// point: the adapter reuses DirectWork's queue, it does not replace it.

export const CLAIM_NODE_KEYS = Object.freeze(['ODA', 'O87', 'UL7', 'MAC', 'DEBIAN'])
// directwork_task_publish only accepts the four inventory nodes; DEBIAN
// publishes through its pilot path.
export const PUBLISH_NODE_KEYS = Object.freeze(['ODA', 'O87', 'UL7', 'MAC'])
export const MAX_SLOTS = 4
export const STEP_STATUSES = Object.freeze(['claimed', 'running', 'succeeded', 'failed'])
export const CLAIMED_ORPHAN_SECONDS = 60
export const STALE_SECONDS = 15 * 60
export const POLL_FRESH_SECONDS = 45

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export class DirectWorkQueueError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'DirectWorkQueueError'
    this.code = code
    this.details = details
  }
}

export function normalizeNodeKey(value) {
  const node = String(value ?? '').trim().toUpperCase()
  if (!CLAIM_NODE_KEYS.includes(node)) {
    throw new DirectWorkQueueError('invalid_node', `node key must be one of ${CLAIM_NODE_KEYS.join(', ')}; the database RPC rejects anything else`, { node })
  }
  return node
}

export function clampSlots(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return MAX_SLOTS
  return Math.min(Math.floor(n), MAX_SLOTS)
}

export function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

function sqlJson(value) {
  return `${sqlLiteral(JSON.stringify(value))}::jsonb`
}

function assertUuid(value, name) {
  if (!UUID_RE.test(String(value ?? ''))) {
    throw new DirectWorkQueueError('invalid_request_id', `${name} must be a canonical uuid`, { value: String(value ?? '') })
  }
  return String(value)
}

function validateStep(step) {
  if (!step || typeof step !== 'object') throw new DirectWorkQueueError('invalid_step', 'step must be an object')
  assertUuid(step.request_id, 'step.request_id')
  normalizeNodeKey(step.node)
  if (!STEP_STATUSES.includes(step.status)) {
    throw new DirectWorkQueueError('invalid_step_status', `step.status must be one of ${STEP_STATUSES.join(', ')}`, { status: step.status })
  }
  if (step.progress !== undefined && step.progress !== null && typeof step.progress !== 'object') {
    throw new DirectWorkQueueError('invalid_step_progress', 'step.progress must be an object or null')
  }
  return {
    request_id: step.request_id,
    node: step.node,
    status: step.status,
    ...(step.checkpoint !== undefined ? { checkpoint: step.checkpoint } : {}),
    ...(step.message !== undefined ? { message: step.message } : {}),
    ...(step.progress !== undefined ? { progress: step.progress } : {}),
    ...(step.job_id !== undefined ? { job_id: step.job_id } : {}),
    ...(step.result !== undefined ? { result: step.result } : {}),
  }
}

export class SupabaseQueueClient {
  constructor(options = {}) {
    const { accessToken, node, slots = MAX_SLOTS, projectRef = '', baseUrl = 'https://api.supabase.com', fetchImpl = globalThis.fetch, requestTimeoutMs = 15000, generation = '' } = options
    if (typeof accessToken !== 'string' || accessToken.trim() === '') {
      throw new DirectWorkQueueError('credential_missing', 'a Supabase access token is required (never stored in logs or reports)')
    }
    if (typeof fetchImpl !== 'function') throw new DirectWorkQueueError('fetch_missing', 'fetch implementation is required')
    this.accessToken = accessToken
    this.node = normalizeNodeKey(node)
    this.slots = clampSlots(slots)
    this.projectRef = projectRef
    this.baseUrl = String(baseUrl).replace(/\/+$/, '')
    this.fetchImpl = fetchImpl
    this.requestTimeoutMs = requestTimeoutMs
    // Process generation used in progress payloads (DirectWork: pid@UTC). It
    // carries no credential and is only used for orphan reconciliation.
    this.generation = generation || `${process.pid}@${new Date().toISOString()}`
  }

  async resolveProjectRef() {
    if (this.projectRef) return this.projectRef
    const response = await this.fetchImpl(`${this.baseUrl}/v1/projects`, {
      headers: { authorization: `Bearer ${this.accessToken}` },
    })
    if (!response.ok) throw new DirectWorkQueueError('project_discovery_failed', `Supabase project discovery HTTP ${response.status}`)
    const projects = await response.json()
    const match = Array.isArray(projects)
      ? projects.find((p) => String(p?.name ?? '').toLowerCase() === 'directwork')
      : undefined
    if (!match || !match.id) throw new DirectWorkQueueError('project_not_found', 'Supabase project named DirectWork was not found')
    this.projectRef = match.id
    return this.projectRef
  }

  async query(sql) {
    const ref = await this.resolveProjectRef()
    const response = await this.fetchImpl(`${this.baseUrl}/v1/projects/${ref}/database/query`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query: String(sql) }),
    })
    const text = await response.text()
    if (!response.ok) {
      const code = response.status === 401 || response.status === 403 ? 'unauthorized' : response.status === 429 ? 'throttled' : 'query_failed'
      throw new DirectWorkQueueError(code, `Supabase database query HTTP ${response.status}`, {
        status: response.status,
        retryAfter: response.headers.get('retry-after') ?? null,
        body: text.slice(0, 500),
      })
    }
    if (!text) return []
    try {
      return JSON.parse(text)
    } catch {
      throw new DirectWorkQueueError('invalid_response', 'Supabase database query returned non-JSON')
    }
  }

  // directwork_task_claim_batch(p_node, p_limit): FOR UPDATE SKIP LOCKED inside
  // the RPC is what makes this safe across phones.
  async claim(limit = this.slots) {
    const n = Math.max(0, Math.min(Number(limit) || 0, this.slots, MAX_SLOTS))
    if (n === 0) return []
    const rows = await this.query(`select request_id,dw_text from public.directwork_task_claim_batch(${sqlLiteral(this.node)},${n})`)
    return (Array.isArray(rows) ? rows : []).map((row) => ({ requestId: row.request_id, dwText: row.dw_text }))
  }

  // directwork_task_publish(p_node, p_dw_text)
  async publish(dwText) {
    if (typeof dwText !== 'string' || dwText.trim() === '') throw new DirectWorkQueueError('invalid_dw_text', 'dw_text must not be empty')
    if (dwText.includes('\0')) throw new DirectWorkQueueError('invalid_dw_text', 'dw_text must not contain NUL')
    if (Buffer.byteLength(dwText, 'utf8') > 1048576) throw new DirectWorkQueueError('invalid_dw_text', 'dw_text exceeds 1 MiB')
    if (!PUBLISH_NODE_KEYS.includes(this.node)) {
      throw new DirectWorkQueueError('invalid_publish_node', `directwork_task_publish accepts ${PUBLISH_NODE_KEYS.join(', ')}`, { node: this.node })
    }
    const rows = await this.query(
      `insert into public.directwork_tasks(request_id,node,status,dw_text) values (gen_random_uuid(),${sqlLiteral(this.node)},'published',${sqlLiteral(dwText)}) returning request_id::text,node,status,dw_text`,
    )
    if (!Array.isArray(rows) || rows.length !== 1) throw new DirectWorkQueueError('publish_unconfirmed', 'publish did not return exactly one row')
    return { requestId: rows[0].request_id, node: rows[0].node, status: rows[0].status, dwText: rows[0].dw_text }
  }

  // Bound publish: caller owns the uuid, so a lost HTTP receipt is replayable
  // without creating a second task.
  async publishBound(requestId, dwText) {
    assertUuid(requestId, 'requestId')
    if (typeof dwText !== 'string' || dwText.trim() === '') throw new DirectWorkQueueError('invalid_dw_text', 'dw_text must not be empty')
    if (!PUBLISH_NODE_KEYS.includes(this.node)) {
      throw new DirectWorkQueueError('invalid_publish_node', `bound publish uses the inventory node keys ${PUBLISH_NODE_KEYS.join(', ')}`, { node: this.node })
    }
    const id = `${sqlLiteral(requestId)}::uuid`
    const cols = 'request_id::text,node,status,dw_text'
    let rows = await this.query(
      `insert into public.directwork_tasks(request_id,node,status,dw_text) values (${id},${sqlLiteral(this.node)},'published',${sqlLiteral(dwText)}) on conflict (request_id) do nothing returning ${cols}`,
    )
    const replayed = !Array.isArray(rows) || rows.length === 0
    if (replayed) rows = await this.query(`select ${cols} from public.directwork_tasks where request_id=${id}`)
    if (!Array.isArray(rows) || rows.length !== 1) throw new DirectWorkQueueError('publish_unconfirmed', 'bound publish could not confirm the row')
    const row = rows[0]
    if (row.request_id !== requestId || row.node !== this.node || row.dw_text !== dwText) {
      throw new DirectWorkQueueError('publish_conflict', 'request_id is bound to different content', { requestId })
    }
    return { requestId, node: row.node, status: row.status, dwText: row.dw_text, replayed }
  }

  // directwork_task_step_batch(p_steps jsonb). One row per input step is
  // returned; a 2xx is not an acknowledgement, the receipt is.
  async stepBatch(steps) {
    if (!Array.isArray(steps) || steps.length === 0) return []
    const payload = steps.map(validateStep)
    const rows = await this.query(`select * from public.directwork_task_step_batch(${sqlJson(payload)})`)
    if (!Array.isArray(rows) || rows.length !== payload.length) {
      throw new DirectWorkQueueError('step_receipt_mismatch', `step batch receipt count ${Array.isArray(rows) ? rows.length : 'invalid'} != ${payload.length}`)
    }
    rows.forEach((row, index) => {
      if (!row || row.request_id !== payload[index].request_id) {
        throw new DirectWorkQueueError('step_receipt_mismatch', 'step batch receipt has the wrong request id')
      }
      if (row.applied !== true) {
        throw new DirectWorkQueueError('step_not_applied', 'step batch receipt says the step was not applied', { requestId: payload[index].request_id })
      }
    })
    return rows
  }

  // Mirror of internal/supabasetransport/consumer.go reapClaimedOrphans:
  // only reclaim a CLAIMED row with no checkpoint after 60 s, and never one
  // this process still owns.
  async reapClaimedOrphans({ ownedRequestIds = [], orphanSeconds = CLAIMED_ORPHAN_SECONDS } = {}) {
    const ids = ownedRequestIds.map((id) => assertUuid(id, 'ownedRequestIds[]'))
    const guard = ids.length === 0 ? '' : ` and request_id not in (${ids.map(sqlLiteral).join(',')})`
    const seconds = Math.max(1, Math.floor(orphanSeconds))
    const sql = `with recovered as (update public.directwork_tasks set status='published',claimed_by=null,updated_at=now() where node=${sqlLiteral(this.node)} and status='claimed' and checkpoint is null${guard} and updated_at < now() - interval '${seconds} seconds' returning request_id) insert into public.directwork_task_events(request_id,node,status,checkpoint,message,progress) select request_id,${sqlLiteral(this.node)},'published','CLAIM_RECOVERED','re-published orphaned claim before dispatch',jsonb_build_object('orphan_seconds',${seconds},'generation',${sqlLiteral(this.generation)}) from recovered`
    const rows = await this.query(sql)
    return (Array.isArray(rows) ? rows : []).map((row) => row.request_id)
  }

  // Mirror of reapStale: claimed/running with no progress for 15 min -> failed.
  async reapStale({ staleSeconds = STALE_SECONDS } = {}) {
    const seconds = Math.max(1, Math.floor(staleSeconds))
    const rows = await this.query(`select request_id from public.directwork_tasks where node=${sqlLiteral(this.node)} and status in ('claimed','running') and updated_at < now() - interval '${seconds} seconds' order by updated_at`)
    const ids = (Array.isArray(rows) ? rows : []).map((row) => row.request_id)
    if (ids.length === 0) return []
    await this.stepBatch(ids.map((requestId) => ({
      request_id: requestId,
      node: this.node,
      status: 'failed',
      checkpoint: 'STALE',
      message: `stale task reclaimed after consumer restart: no progress for at least ${seconds}s`,
      progress: { stale_seconds: seconds, reconciled: true, generation: this.generation },
      result: { status: 'STALE', error: 'no progress', reconciled: true },
    })))
    return ids
  }

  // Running rows left by an older process generation.
  async reapGenerationOrphans() {
    const rows = await this.query(`select request_id from public.directwork_tasks where node=${sqlLiteral(this.node)} and status='running' and coalesce(progress->>'generation','') <> '' and coalesce(progress->>'generation','') <> ${sqlLiteral(this.generation)} and coalesce(progress->>'capability_id','') <> 'DIRECTWORK.RUNTIME.UPGRADE' order by updated_at`)
    const ids = (Array.isArray(rows) ? rows : []).map((row) => row.request_id)
    if (ids.length === 0) return []
    await this.stepBatch(ids.map((requestId) => ({
      request_id: requestId,
      node: this.node,
      status: 'failed',
      checkpoint: 'ORPHANED',
      message: 'old-generation running task detached after consumer restart',
      progress: { derived_state: 'STUCK_DETACHED', generation: this.generation, reconciled: true },
      result: { status: 'FAILED', error: 'old generation', detached: true, reconciled: true },
    })))
    return ids
  }

  // Diagnostic heartbeat state. The heartbeat itself is the poll pulse the
  // claim RPC writes: one row per node, refreshed at most every 15 s.
  async claimPollState({ now = Date.now() } = {}) {
    const rows = await this.query(`select last_claim_poll_at from directwork_auth_private.worker_poll_pulse where node=${sqlLiteral(this.node)}`)
    if (!Array.isArray(rows) || rows.length === 0) return { state: 'NOT_REPORTED', lastClaimPollAt: null }
    const lastClaimPollAt = rows[0].last_claim_poll_at
    const fresh = now - Date.parse(lastClaimPollAt) <= POLL_FRESH_SECONDS * 1000
    return { state: fresh ? 'FRESH_CLAIM_POLL' : 'STALE_CLAIM_POLL', lastClaimPollAt }
  }
}
