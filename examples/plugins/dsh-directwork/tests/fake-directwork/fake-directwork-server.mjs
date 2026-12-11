// Fake DirectWork server for adapter tests.
//
// It implements two surfaces with the same shapes as the real deployment:
//   * the Supabase Management API SQL endpoint used by
//     internal/supabasetransport (POST /v1/projects/{ref}/database/query), with
//     an in-memory directwork_tasks / directwork_task_events / worker_poll_pulse;
//   * the local DirectWork work plane on :8787 (/v1/work, /v1/node/status,
//     /v1/local/jobs/{id}/receipt).
//
// The SQL text is produced by our adapter and pattern-matched here, which is
// exactly what proves the adapter emits the same statements DirectWork uses.
// No real credential is ever involved: the only token is the literal
// "test-token" (or whatever the test passes).

import http from 'node:http'
import crypto from 'node:crypto'

export const CLAIM_NODE_KEYS = Object.freeze(['ODA', 'O87', 'UL7', 'MAC', 'DEBIAN'])
export const PUBLISH_NODE_KEYS = Object.freeze(['ODA', 'O87', 'UL7', 'MAC'])
export const TERMINAL_WORK_STATUSES = Object.freeze(['succeeded', 'failed', 'timed_out', 'cancelled'])

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function nowIso(db) {
  return new Date(db.now()).toISOString()
}

function json(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => { data += chunk })
    req.on('end', () => resolve(data))
    req.on('error', reject)
  })
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`
}

export function createFakeDb() {
  let eventSeq = 0
  let workEventSeq = 0
  let workSeq = 0
  return {
    tasks: new Map(),
    events: [],
    pulse: new Map(),
    works: new Map(),
    byDispatch: new Map(),
    workEvents: [],
    artifacts: new Map(),
    receipts: new Map(),
    requestLog: [],
    queryLog: [],
    // Tests may replace now() to control the heartbeat throttle / reap windows.
    now: () => Date.now(),
    nextEventSeq: () => ++eventSeq,
    nextWorkEventSeq: () => ++workEventSeq,
    nextWorkId: () => `dw-fake-${String(++workSeq).padStart(6, '0')}`,
    // Tests may force a malformed step-batch receipt.
    stepReceiptOverride: null,
  }
}

export function seedTask(db, overrides = {}) {
  const created = overrides.created_at ?? nowIso(db)
  const task = {
    request_id: overrides.request_id ?? crypto.randomUUID(),
    node: overrides.node ?? null,
    dw_text: overrides.dw_text ?? 'RUNTIME / status',
    status: overrides.status ?? 'published',
    claimed_by: overrides.claimed_by ?? null,
    job_id: overrides.job_id ?? null,
    checkpoint: overrides.checkpoint ?? null,
    message: overrides.message ?? null,
    progress: overrides.progress ?? null,
    result: overrides.result ?? null,
    slots_log: overrides.slots_log ?? null,
    created_at: created,
    updated_at: overrides.updated_at ?? created,
  }
  db.tasks.set(task.request_id, task)
  return task
}

function pushTaskEvent(db, event) {
  db.events.push({
    event_id: db.nextEventSeq(),
    request_id: event.request_id,
    node: event.node ?? null,
    job_id: event.job_id ?? null,
    status: event.status,
    checkpoint: event.checkpoint ?? null,
    message: event.message ?? null,
    progress: event.progress ?? null,
    content: event.content ?? null,
    created_at: nowIso(db),
  })
}

function pushWorkEvent(db, workId, type, detail = '') {
  db.workEvents.push({
    seq: db.nextWorkEventSeq(),
    work_id: workId,
    type,
    detail,
    created_at: nowIso(db),
  })
}

function taskRow(task) {
  return {
    request_id: task.request_id,
    node: task.node,
    dw_text: task.dw_text,
    status: task.status,
    claimed_by: task.claimed_by,
    job_id: task.job_id,
    checkpoint: task.checkpoint,
    message: task.message,
    progress: task.progress,
    result: task.result,
    slots_log: task.slots_log,
    created_at: task.created_at,
    updated_at: task.updated_at,
  }
}

function byCreatedThenId(a, b) {
  const t = Date.parse(a.created_at) - Date.parse(b.created_at)
  return t !== 0 ? t : a.request_id.localeCompare(b.request_id)
}

// Mirrors the 15-second poll-only heartbeat throttle in worker_poll_pulse.sql.
function touchPulse(db, node) {
  if (!['DEBIAN', 'ODA', 'O87', 'MAC'].includes(node)) return
  const now = db.now()
  const previous = db.pulse.get(node)
  if (previous && now - Date.parse(previous) < 15000) return
  db.pulse.set(node, new Date(now).toISOString())
}

function claimTasks(db, node, limit) {
  if (!CLAIM_NODE_KEYS.includes(node)) throw new Error('invalid node')
  let n = Math.max(0, Math.min(Number(limit) || 0, 4))
  touchPulse(db, node)
  if (n === 0) return []
  const candidates = [...db.tasks.values()]
    .filter((t) => t.status === 'published' && (t.node === node || (t.node === null && node !== 'DEBIAN')))
    .sort(byCreatedThenId)
    .slice(0, n)
  for (const task of candidates) {
    task.status = 'claimed'
    task.claimed_by = node
    task.updated_at = nowIso(db)
    pushTaskEvent(db, { request_id: task.request_id, node, status: 'claimed', checkpoint: 'CLAIMED', message: 'task claimed' })
  }
  return candidates.map(taskRow)
}

function applyStep(db, step) {
  const task = db.tasks.get(step.request_id)
  if (!task) return { request_id: step.request_id, applied: false }
  if (task.claimed_by && task.claimed_by !== step.node) return { request_id: step.request_id, applied: false }
  if (!['claimed', 'running', 'succeeded', 'failed'].includes(step.status)) throw new Error('invalid status')
  task.status = step.status
  task.claimed_by = task.claimed_by ?? step.node
  task.job_id = step.job_id ?? task.job_id
  task.checkpoint = step.checkpoint ?? null
  task.message = step.message ?? null
  task.progress = step.progress ?? null
  task.result = step.result ?? task.result
  // Migration 20261012110000: terminal step writes slots_log in the same UPDATE.
  if (step.result && typeof step.result === 'object' && step.result.slot_log !== undefined) task.slots_log = step.result.slot_log
  task.updated_at = nowIso(db)
  pushTaskEvent(db, {
    request_id: step.request_id,
    node: step.node,
    job_id: step.job_id,
    status: step.status,
    checkpoint: step.checkpoint,
    message: step.message,
    progress: step.progress,
    content: step.result,
  })
  return { request_id: step.request_id, applied: true }
}

function parseJsonbLiteral(sql, prefix, suffix) {
  const start = sql.indexOf(prefix)
  if (start < 0) return null
  const bodyStart = start + prefix.length
  const end = sql.lastIndexOf(suffix)
  if (end < bodyStart) return null
  return sql.slice(bodyStart, end).replace(/''/g, "'")
}

function publishTask(db, node, dwText) {
  if (!PUBLISH_NODE_KEYS.includes(node)) throw new Error('invalid node')
  if (typeof dwText !== 'string' || dwText.trim() === '') throw new Error('dw_text must not be empty')
  if (Buffer.byteLength(dwText, 'utf8') > 1048576) throw new Error('dw_text exceeds 1 MiB')
  const task = seedTask(db, { node, dw_text: dwText, status: 'published' })
  return { request_id: task.request_id, node, status: task.status, dw_text: task.dw_text }
}

function insertBound(db, requestId, node, dwText) {
  if (!PUBLISH_NODE_KEYS.includes(node)) throw new Error('invalid node')
  if (db.tasks.has(requestId)) return []
  const task = seedTask(db, { request_id: requestId, node, dw_text: dwText, status: 'published' })
  return [{ request_id: task.request_id, node, status: task.status, dw_text: task.dw_text }]
}

// The subset of SQL the adapter (and DirectWork's own transport) emits.
export function executeManagementQuery(db, sql) {
  const text = String(sql)

  const claim = text.match(/directwork_task_claim_batch\('([A-Z0-9_]+)',\s*(\d+)\)/)
  if (claim) return claimTasks(db, claim[1], Number(claim[2]))

  const stepBatch = parseJsonbLiteral(text, "select * from public.directwork_task_step_batch('", "'::jsonb)")
  if (stepBatch !== null && text.startsWith('select * from public.directwork_task_step_batch(')) {
    if (db.stepReceiptOverride) return db.stepReceiptOverride(JSON.parse(stepBatch))
    return JSON.parse(stepBatch).map((step) => applyStep(db, step))
  }

  if (text.startsWith('insert into public.directwork_tasks(request_id,node,status,dw_text) values (gen_random_uuid(),')) {
    const m = text.match(/^insert into public\.directwork_tasks\(request_id,node,status,dw_text\) values \(gen_random_uuid\(\),'([^']*)','published','([\s\S]*?)'\) returning request_id::text,node,status,dw_text$/)
    if (!m) throw new Error('unsupported publish SQL')
    return [publishTask(db, m[1], m[2].replace(/''/g, "'"))]
  }

  const boundInsert = text.match(/^insert into public\.directwork_tasks\(request_id,node,status,dw_text\) values \('([0-9a-f-]{36})'::uuid,'([^']*)','published','([\s\S]*?)'\) on conflict \(request_id\) do nothing returning request_id::text,node,status,dw_text$/)
  if (boundInsert) return insertBound(db, boundInsert[1], boundInsert[2], boundInsert[3].replace(/''/g, "'"))

  const boundRead = text.match(/^select request_id::text,node,status,dw_text from public\.directwork_tasks where request_id='([0-9a-f-]{36})'::uuid$/)
  if (boundRead) {
    const task = db.tasks.get(boundRead[1])
    return task ? [{ request_id: task.request_id, node: task.node, status: task.status, dw_text: task.dw_text }] : []
  }

  const reapClaimed = text.match(/^with recovered as \(update public\.directwork_tasks set status='published',claimed_by=null,updated_at=now\(\) where node='([^']+)' and status='claimed' and checkpoint is null([\s\S]*?) and updated_at < now\(\) - interval '(\d+) seconds' returning request_id\) insert into public\.directwork_task_events/)
  if (reapClaimed) {
    const [, node, guardPart, seconds] = reapClaimed
    const guardMatch = guardPart.match(/and request_id not in \(([^)]*)\)/)
    const guarded = guardMatch ? [...guardMatch[1].matchAll(/'([0-9a-f-]{36})'/g)].map((m) => m[1]) : []
    const cutoff = db.now() - Number(seconds) * 1000
    const recovered = []
    for (const task of db.tasks.values()) {
      if (task.node !== node || task.status !== 'claimed' || task.checkpoint !== null) continue
      if (Date.parse(task.updated_at) >= cutoff) continue
      if (guarded.includes(task.request_id)) continue
      task.status = 'published'
      task.claimed_by = null
      task.updated_at = nowIso(db)
      recovered.push(task.request_id)
      pushTaskEvent(db, { request_id: task.request_id, node, status: 'published', checkpoint: 'CLAIM_RECOVERED', message: 're-published orphaned claim before dispatch' })
    }
    return recovered.map((request_id) => ({ request_id }))
  }

  const stale = text.match(/^select request_id from public\.directwork_tasks where node='([^']+)' and status in \('claimed','running'\) and updated_at < now\(\) - interval '(\d+) seconds' order by updated_at$/)
  if (stale) {
    const cutoff = db.now() - Number(stale[2]) * 1000
    return [...db.tasks.values()]
      .filter((t) => t.node === stale[1] && ['claimed', 'running'].includes(t.status) && Date.parse(t.updated_at) < cutoff)
      .sort((a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at))
      .map((t) => ({ request_id: t.request_id }))
  }

  const generation = text.match(/^select request_id from public\.directwork_tasks where node='([^']+)' and status='running' and coalesce\(progress->>'generation',''\) <> '' and coalesce\(progress->>'generation',''\) <> '([^']*)' and coalesce\(progress->>'capability_id',''\) <> 'DIRECTWORK\.RUNTIME\.UPGRADE' order by updated_at$/)
  if (generation) {
    return [...db.tasks.values()]
      .filter((t) => t.node === generation[1] && t.status === 'running' && t.progress && t.progress.generation && t.progress.generation !== generation[2] && t.progress.capability_id !== 'DIRECTWORK.RUNTIME.UPGRADE')
      .sort((a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at))
      .map((t) => ({ request_id: t.request_id }))
  }

  const pulse = text.match(/^select last_claim_poll_at from directwork_auth_private\.worker_poll_pulse where node='([^']+)'$/)
  if (pulse) {
    const value = db.pulse.get(pulse[1])
    return value ? [{ last_claim_poll_at: value }] : []
  }

  throw new Error(`fake DirectWork: unsupported SQL: ${text.slice(0, 160)}`)
}

function submitWork(db, res, body) {
  let request
  try { request = JSON.parse(body) } catch { return json(res, 400, { error: 'invalid JSON body' }) }
  if (typeof request.command !== 'string' || request.command.trim() === '' || request.command.includes('\n') || request.command.includes('\0')) {
    return json(res, 400, { error: 'command must be a non-empty single line' })
  }
  if (typeof request.cwd !== 'string' || request.cwd.trim() === '') return json(res, 400, { error: 'cwd must be an existing directory' })
  const canonical = { ...request, timeout_sec: request.timeout_sec ?? 3600 }
  const digest = crypto.createHash('sha256').update(stableStringify(canonical)).digest('hex')
  if (request.dispatch_id) {
    const previous = db.byDispatch.get(request.dispatch_id)
    if (previous) {
      if (previous.digest !== digest) return json(res, 409, { error: 'dispatch_id is already bound to another or unverifiable request' })
      return json(res, 202, db.works.get(previous.work_id))
    }
  }
  const work = {
    work_id: db.nextWorkId(),
    dispatch_id: request.dispatch_id ?? '',
    case_id: request.case_id ?? '',
    revision: request.revision ?? '',
    project: request.project ?? '',
    machine: request.machine ?? '',
    command: request.command,
    cwd: request.cwd,
    workspace_root: request.workspace_root ?? '',
    timeout_sec: canonical.timeout_sec,
    env: request.env ?? {},
    status: 'pending',
    slot: 0,
    pid: 0,
    exit_code: 0,
    created_at: nowIso(db),
  }
  db.works.set(work.work_id, work)
  if (request.dispatch_id) db.byDispatch.set(request.dispatch_id, { digest, work_id: work.work_id })
  pushWorkEvent(db, work.work_id, 'accepted')
  return json(res, 202, work)
}

function handleWorkPlane(db, req, res, url, body) {
  if (req.method === 'GET' && url.pathname === '/v1/node/status') {
    return json(res, 200, {
      online: true,
      machine: 'fake-phone',
      busy: 0,
      queued: [...db.works.values()].filter((w) => w.status === 'pending').length,
      max_workers: 4,
      build: { version: '0.0.0-fake' },
    })
  }

  if (url.pathname === '/v1/work') {
    if (req.method === 'POST') return submitWork(db, res, body)
    if (req.method === 'GET') {
      const limit = Number(url.searchParams.get('limit') ?? 100)
      const works = [...db.works.values()].reverse().slice(0, limit)
      return json(res, 200, { works })
    }
  }

  const workRoute = url.pathname.match(/^\/v1\/work\/([^/]+)(\/[a-z]+)?$/)
  if (workRoute) {
    const work = db.works.get(decodeURIComponent(workRoute[1]))
    const suffix = workRoute[2] ?? ''
    if (!work) return json(res, 404, { error: 'work not found' })
    if (suffix === '' && req.method === 'GET') return json(res, 200, work)
    if (suffix === '/events' && req.method === 'GET') {
      return json(res, 200, { events: db.workEvents.filter((e) => e.work_id === work.work_id) })
    }
    if (suffix === '/cancel' && req.method === 'POST') {
      work.status = 'cancelled'
      work.finished_at = nowIso(db)
      pushWorkEvent(db, work.work_id, 'cancelled', '')
      return json(res, 200, { ok: true })
    }
    if (suffix === '/retry' && req.method === 'POST') {
      const confirmed = work.status === 'failed' && work.exit_code > 0 && work.started_at && work.finished_at
      if (!confirmed) {
        return json(res, 400, { error: `work ${work.work_id} cannot be retried: prior attempt has no confirmed failed exit` })
      }
      work.status = 'pending'
      work.slot = 0
      work.pid = 0
      work.exit_code = 0
      delete work.claimed_at
      delete work.started_at
      delete work.finished_at
      delete work.heartbeat_at
      pushWorkEvent(db, work.work_id, 'retry', '')
      return json(res, 200, { ok: true })
    }
    if (suffix === '/artifacts' && req.method === 'GET') {
      return json(res, 200, { artifacts: db.artifacts.get(work.work_id) ?? [] })
    }
  }

  const receiptRoute = url.pathname.match(/^\/v1\/local\/jobs\/([^/]+)\/receipt$/)
  if (receiptRoute && req.method === 'GET') {
    const receipt = db.receipts.get(decodeURIComponent(receiptRoute[1]))
    if (!receipt) return json(res, 404, { error: 'receipt not found' })
    return json(res, 200, receipt)
  }

  return json(res, 404, { error: 'not found' })
}

export async function startFakeDirectWork(options = {}) {
  const token = options.token ?? 'test-token'
  const projectRef = options.projectRef ?? 'abcdefghijklmnopqrst'
  const projectName = options.projectName ?? 'DirectWork'
  const db = createFakeDb()
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fake')
    const authorized = req.headers.authorization === `Bearer ${token}`
    db.requestLog.push({ method: req.method, path: url.pathname, authorized })
    try {
      if (req.method === 'GET' && url.pathname === '/v1/projects') {
        if (!authorized) return json(res, 401, { message: 'unauthorized' })
        return json(res, 200, [{ id: projectRef, name: projectName }])
      }
      const queryRoute = url.pathname.match(/^\/v1\/projects\/([^/]+)\/database\/query$/)
      if (req.method === 'POST' && queryRoute) {
        if (!authorized) return json(res, 401, { message: 'unauthorized' })
        if (queryRoute[1] !== projectRef) return json(res, 404, { message: 'project not found' })
        const body = await readBody(req)
        const { query } = JSON.parse(body || '{}')
        db.queryLog.push(String(query))
        return json(res, 200, executeManagementQuery(db, query))
      }
      if (url.pathname.startsWith('/v1/work') || url.pathname === '/v1/node/status' || url.pathname.startsWith('/v1/local/jobs/')) {
        const body = req.method === 'POST' ? await readBody(req) : ''
        return handleWorkPlane(db, req, res, url, body)
      }
      return json(res, 404, { error: 'not found' })
    } catch (error) {
      // Mirrors a PostgreSQL error surfaced through the Management API.
      return json(res, 400, { message: String(error && error.message ? error.message : error) })
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    projectRef,
    db,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value)
}
