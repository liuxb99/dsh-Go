/**
 * Session orchestrator prototype for dsh-directwork.
 *
 * Pure JavaScript, dependency-injected: this module imports no DSH package and
 * starts no second framework. The Lead wires the real DSH services
 * (`ctx.agents`, `ctx.agentPresets`, `ctx.llm`, `ctx.agentDefaultModel`,
 * `ctx.agentTeams`, `ctx.sessions`) into the ports below.
 *
 *   createSessionOrchestrator({
 *     agents,            // { create(opts), get?(sessionId), resume?(opts) }
 *     agentPresets,      // { mount(agentCtx, presetId) }
 *     llm,               // { listProviders?(), listModels?(provider), isFree?(selection) }
 *     agentDefaultModel, // { currentSelection() } -- accepted, NEVER used as a fallback
 *     agentTeams,        // { spawnTeammate(lead, req), createTask(lead, req),
 *                        //   listTasks?(lead), listMembers?(lead) }
 *     sessions,          // { findActive(taskId), save(record), flush(session),
 *                        //   finish(sessionId, patch), saveCheckpoint(taskId, cp),
 *                        //   loadCheckpoint(taskId) }
 *     clock,             // { now(), setTimeout, clearTimeout } (optional)
 *     log,               // { info, warn, error, debug } (optional)
 *     report,            // optional fn({ taskId, phase, at, ...detail })
 *     newSessionId,      // optional () => string (defaults to crypto.randomUUID)
 *   })
 *
 * The returned API is the one named by the R01-C task:
 *   resolveFreeModel(policy), ensureConversation(task), isUserBusy(session),
 *   startTeam(agent, { roles, tasks }), checkpointAndContinue(task, reason),
 *   drive(task), plus reports() / busyRecords() diagnostics.
 *
 * The real DSH 0.2.2-rc.1 shapes this prototype mirrors (from
 * docs/baseline/DSH-API-AUDIT.md):
 *   ctx.agents.create({ sessionId, agentOptions: { provider, model },
 *                        meta: { cwd, agentPreset }, seed?, setup })
 *   ctx.agentTeams.spawnTeammate(lead, { name, description, prompt, context, signal })
 *     -- `prompt` is model content blocks in the real service
 *   ctx.agentTeams.createTask(lead, { subject, description, blockedBy, writeScopes })
 *   agent.followup(message) / agent.whenIdle() / agent.model.select(...)
 *
 * Message objects returned by `makeUserMessage` are prototype-level:
 * `{ role: 'user', content: [{ type: 'text', text }], source }`. The real
 * adapter maps them to `createUserMessage(...)` from `@deepseek-ai/dsh-llm`.
 */

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** No allowlisted free model can be used. Never replaced by a paid default. */
export class FreeModelUnavailable extends Error {
  constructor(message = 'No free model is available', details = {}) {
    super(message)
    this.name = 'FreeModelUnavailable'
    this.code = 'FREE_MODEL_UNAVAILABLE'
    Object.assign(this, details)
  }
}

/** The task's session is being operated by the user; the orchestrator refuses. */
export class UserBusy extends Error {
  constructor(message = 'The session is operated by the user', details = {}) {
    super(message)
    this.name = 'UserBusy'
    this.code = 'USER_BUSY'
    Object.assign(this, details)
  }
}

/** An existing session must be reused but its Agent could not be loaded/resumed. */
export class SessionResumeUnavailable extends Error {
  constructor(message = 'The existing session could not be resumed', details = {}) {
    super(message)
    this.name = 'SessionResumeUnavailable'
    this.code = 'SESSION_RESUME_UNAVAILABLE'
    Object.assign(this, details)
  }
}

/** Invalid team DAG input (cycle or missing dependency). */
export class TeamDagError extends Error {
  constructor(message, code = 'TEAM_DAG_INVALID', details = {}) {
    super(message)
    this.name = 'TeamDagError'
    this.code = code
    Object.assign(this, details)
  }
}

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function toArray(value) {
  if (value == null) return []
  return Array.isArray(value) ? value.filter((item) => item != null) : [value]
}

function unique(values) {
  return [...new Set(values.filter((value) => value != null && value !== ''))]
}

function normalizeError(error) {
  if (!error) return { code: 'UNKNOWN', message: 'Unknown error' }
  if (typeof error === 'string') return { code: 'UNKNOWN', message: error }
  return {
    code: String(error.code ?? error.name ?? 'UNKNOWN'),
    message: String(error.message ?? error.reason ?? error.code ?? 'Unknown error')
  }
}

function isFreeModelUnavailable(error) {
  return Boolean(error)
    && (error.code === 'FREE_MODEL_UNAVAILABLE' || error.name === 'FreeModelUnavailable')
}

/** Prototype user message; the real adapter maps it to createUserMessage(). */
export function makeUserMessage(text, source = { kind: 'user' }) {
  return { role: 'user', content: [{ type: 'text', text: String(text) }], source }
}

function defaultClock() {
  return {
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle)
  }
}

const noopLog = { info() {}, warn() {}, error() {}, debug() {} }

function defaultSessionId() {
  const uuid = globalThis.crypto?.randomUUID?.()
  if (uuid) return `dw-${uuid}`
  return `dw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

// ---------------------------------------------------------------------------
// Free-model policy
// ---------------------------------------------------------------------------

/**
 * Normalize one allowlist entry: `model`, `provider/model` or `{ provider, model }`.
 * A bare model id keeps `provider` undefined; it is resolved from the catalog.
 */
export function normalizeModelEntry(entry) {
  if (typeof entry === 'string') {
    const text = entry.trim()
    const slash = text.indexOf('/')
    if (slash <= 0) return { provider: undefined, model: text }
    return { provider: text.slice(0, slash), model: text.slice(slash + 1) }
  }
  if (entry !== null && typeof entry === 'object') {
    return {
      provider: entry.provider ?? undefined,
      model: String(entry.model ?? entry.id ?? '')
    }
  }
  return { provider: undefined, model: '' }
}

function modelKey(entry) {
  return `${entry.provider ?? ''}/${entry.model}`
}

function formatModel(entry) {
  return entry.provider ? `${entry.provider}/${entry.model}` : entry.model
}

async function discoverCatalog(llm) {
  if (!llm || typeof llm.listProviders !== 'function') return null
  const providers = toArray(await llm.listProviders())
  const catalog = []
  for (const provider of providers) {
    const providerId = typeof provider === 'string'
      ? provider
      : provider?.id ?? provider?.provider ?? provider?.name
    if (!providerId) continue
    if (typeof llm.listModels !== 'function') {
      catalog.push({ provider: providerId, model: undefined })
      continue
    }
    let models
    try {
      models = await llm.listModels(providerId)
    } catch {
      continue
    }
    for (const model of toArray(models)) {
      const modelId = typeof model === 'string' ? model : model?.id ?? model?.model ?? model?.name
      if (modelId) catalog.push({ provider: String(providerId), model: String(modelId) })
    }
  }
  return catalog
}

/**
 * Resolve a free model from an explicit allowlist.
 *
 * Rules:
 * - The allowlist is the complete universe. An empty/missing allowlist throws;
 *   the default model is never consulted.
 * - `prefer` only reorders within the allowlist.
 * - A model is usable only if it is allowlisted AND (when the deployment can
 *   answer) reported free by `llm.isFree`.
 * - No null target is ever returned: the result always has provider + model.
 *
 * @returns {Promise<{ provider: string, model: string }>}
 * @throws {FreeModelUnavailable}
 */
export async function resolveFreeModel(policy, llm = {}) {
  const allow = toArray(policy?.allow).map(normalizeModelEntry).filter((entry) => entry.model)
  if (allow.length === 0) {
    throw new FreeModelUnavailable(
      'No free model allowlist is configured; refusing to fall back to the default model'
    )
  }
  const prefer = new Set(
    toArray(policy?.prefer).map(normalizeModelEntry).filter((entry) => entry.model).map(modelKey)
  )
  const ordered = [...allow].sort(
    (left, right) => Number(prefer.has(modelKey(right))) - Number(prefer.has(modelKey(left)))
  )
  const catalog = await discoverCatalog(llm)

  for (const entry of ordered) {
    let provider = entry.provider
    if (catalog !== null) {
      const matches = catalog.filter(
        (item) => item.model === entry.model && (provider === undefined || item.provider === provider)
      )
      if (matches.length === 0) continue
      provider = provider ?? matches[0].provider
    } else if (provider === undefined) {
      // Without a catalog a bare model id cannot be pinned to a provider, and
      // returning a null provider would let the live default leak in.
      continue
    }
    if (typeof llm.isFree === 'function') {
      const free = await llm.isFree({ provider, model: entry.model })
      if (!free) continue
    }
    return { provider, model: entry.model }
  }

  throw new FreeModelUnavailable(
    `No allowlisted free model is available (allow: ${ordered.map(formatModel).join(', ')})`
  )
}

/**
 * Assert an already-resolved selection is still inside the free allowlist.
 * Used when a checkpoint carries a model forward across sessions.
 */
export function assertFreeSelection(selection, policy) {
  if (!selection?.model) {
    throw new FreeModelUnavailable('Refusing a model selection without a model id')
  }
  const allow = toArray(policy?.allow).map(normalizeModelEntry).filter((entry) => entry.model)
  const allowed = allow.some(
    (entry) => entry.model === selection.model
      && (entry.provider === undefined || entry.provider === selection.provider)
  )
  if (!allowed) {
    throw new FreeModelUnavailable(
      `Refusing model ${formatModel(selection)}: it is not explicitly allowlisted as free`
    )
  }
  return { provider: selection.provider, model: selection.model }
}

// ---------------------------------------------------------------------------
// Team planning helpers
// ---------------------------------------------------------------------------

function normalizeRoles(roles) {
  if (roles == null) return []
  if (Array.isArray(roles)) {
    return roles.map((role, index) => {
      if (typeof role === 'string') {
        return { name: role, description: role, prompt: role, context: 'fresh' }
      }
      const name = String(role?.name ?? `teammate-${index + 1}`)
      const description = String(role?.description ?? role?.role ?? name)
      return {
        name,
        description,
        prompt: String(role?.prompt ?? role?.task ?? description),
        context: role?.context === 'fork' ? 'fork' : 'fresh'
      }
    })
  }
  if (typeof roles === 'object') {
    return Object.entries(roles).map(([name, value]) => {
      if (typeof value === 'string') {
        return { name, description: value, prompt: value, context: 'fresh' }
      }
      const description = String(value?.description ?? value?.role ?? name)
      return {
        name,
        description,
        prompt: String(value?.prompt ?? value?.task ?? description),
        context: value?.context === 'fork' ? 'fork' : 'fresh'
      }
    })
  }
  return []
}

function normalizeTeamTasks(tasks) {
  return toArray(tasks).map((task, index) => {
    if (typeof task === 'string') {
      return { id: `task-${index + 1}`, subject: task, description: task, blockedBy: [], writeScopes: [] }
    }
    const id = String(task?.id ?? `task-${index + 1}`)
    const subject = String(task?.subject ?? task?.title ?? id)
    return {
      id,
      subject,
      description: String(task?.description ?? task?.details ?? subject),
      blockedBy: unique(toArray(task?.blockedBy ?? task?.blocked_by ?? task?.dependencies).map(String)),
      writeScopes: toArray(task?.writeScopes ?? task?.write_scopes).map(String)
    }
  })
}

/** Topologically order the DAG; throw on cycles or missing dependencies. */
function orderTasks(tasks) {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const state = new Map()
  const ordered = []
  const visit = (id, chain) => {
    const current = state.get(id)
    if (current === 'done') return
    if (current === 'visiting') {
      throw new TeamDagError(`Team task graph has a cycle: ${[...chain, id].join(' -> ')}`, 'TEAM_DAG_CYCLE')
    }
    const task = byId.get(id)
    if (!task) {
      throw new TeamDagError(`Team task dependency '${id}' is not defined`, 'TEAM_DAG_MISSING', { missing: id })
    }
    state.set(id, 'visiting')
    for (const dependency of task.blockedBy) visit(dependency, [...chain, id])
    state.set(id, 'done')
    ordered.push(task)
  }
  for (const task of tasks) visit(task.id, [])
  return ordered
}

const TASK_MARKER = /\[dsh-directwork-task:([^\]]+)\]/

function taskMarker(id) {
  return `[dsh-directwork-task:${id}]`
}

function taskMarkerId(task) {
  const match = TASK_MARKER.exec(String(task?.description ?? ''))
  return match ? match[1] : null
}

// ---------------------------------------------------------------------------
// Checkpoint helpers
// ---------------------------------------------------------------------------

function buildCheckpoint(task, reason, previous) {
  const source = task?.checkpoint ?? {}
  return {
    version: 1,
    taskId: task.id,
    reason: String(reason),
    at: new Date().toISOString(),
    fromSessionId: previous?.sessionId ?? null,
    summary: String(source.summary ?? task.summary ?? ''),
    handoff: String(source.handoff ?? task.handoff ?? ''),
    completed: unique(toArray(source.completed ?? task.completed).map(String)),
    nextTasks: unique(toArray(source.nextTasks ?? task.nextTasks).map(String)),
    blockers: unique(toArray(source.blockers ?? task.blockers).map(String)),
    model: previous?.model ?? task.model ?? null
  }
}

function bulletList(items, empty = '(none)') {
  const list = toArray(items)
  return list.length === 0 ? `- ${empty}` : list.map((item) => `- ${item}`).join('\n')
}

/** Self-contained prompt for the continuation session. */
export function buildContinuationPrompt(checkpoint) {
  const reasonText = checkpoint.reason === 'model_quota'
    ? 'The previous session stopped because the model quota/rate limit was exhausted.'
    : 'The previous session ran out of context.'
  return [
    '# Continuation checkpoint',
    '',
    `Reason: ${checkpoint.reason} (${reasonText})`,
    `Previous session: ${checkpoint.fromSessionId ?? '(none)'}`,
    `Task: ${checkpoint.taskId}`,
    `Checkpoint time: ${checkpoint.at}`,
    '',
    'You are continuing the SAME DirectWork task in a fresh conversation.',
    'Do not start over and do not redo completed work.',
    '',
    '## Summary',
    '',
    checkpoint.summary || '(no summary recorded)',
    '',
    '## Handoff',
    '',
    checkpoint.handoff || '(no handoff recorded)',
    '',
    '## Completed',
    '',
    bulletList(checkpoint.completed),
    '',
    '## Next tasks',
    '',
    bulletList(checkpoint.nextTasks),
    '',
    '## Blockers',
    '',
    bulletList(checkpoint.blockers),
    '',
    'Continue from the next task, keep the same acceptance criteria, and finish with a',
    'handoff report (what changed, evidence, remaining work).'
  ].join('\n')
}

// ---------------------------------------------------------------------------
// Outcome classification
// ---------------------------------------------------------------------------

const CONTINUATION_CODES = new Map([
  ['CONTEXT_EXHAUSTED', 'context_exhausted'],
  ['CONTEXT_LENGTH_EXCEEDED', 'context_exhausted'],
  ['CONTEXT_OVERFLOW', 'context_exhausted'],
  ['MAX_TOKENS', 'context_exhausted'],
  ['MAX_CONTEXT', 'context_exhausted'],
  ['RATE_LIMIT', 'model_quota'],
  ['QUOTA_EXCEEDED', 'model_quota'],
  ['INSUFFICIENT_QUOTA', 'model_quota'],
  ['MODEL_QUOTA_EXCEEDED', 'model_quota']
])

function continuationReasonOf(code) {
  if (!code) return null
  return CONTINUATION_CODES.get(String(code)) ?? CONTINUATION_CODES.get(String(code).toUpperCase()) ?? null
}

const RETRYABLE_CODES = new Set([
  'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', 'OVERLOADED', 'INTERRUPTED'
])

function classifyOutcome(outcome, agent) {
  const raw = outcome ?? agent?.outcome ?? {}
  const source = typeof raw === 'string' ? { summary: raw } : (raw ?? {})
  const error = source.error ? normalizeError(source.error) : null
  const code = String(error?.code ?? source.code ?? source.reasonCode ?? '')
  const continuationReason = continuationReasonOf(code)
    ?? (source.continuation ? String(source.continuation) : null)
  const rawStatus = String(source.status ?? '')
  let status
  if (['succeeded', 'completed', 'complete'].includes(rawStatus)) status = 'succeeded'
  else if (['failed', 'error'].includes(rawStatus)) status = 'failed'
  else if (['blocked'].includes(rawStatus)) status = 'blocked'
  else if (['interrupted', 'aborted', 'timeout', 'cancelled'].includes(rawStatus)) status = 'interrupted'
  else status = error ? 'failed' : 'succeeded'
  if (status === 'failed' && RETRYABLE_CODES.has(code)) status = 'interrupted'
  return {
    status,
    reason: continuationReason ?? (error?.code ?? source.reason ?? status),
    continuationReason,
    summary: String(source.summary ?? ''),
    error
  }
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

/**
 * Create a session orchestrator bound to injected ports.
 */
export function createSessionOrchestrator(deps = {}) {
  const {
    agents,
    agentPresets,
    llm,
    agentDefaultModel,
    agentTeams,
    sessions,
    report: reportPort,
    newSessionId = defaultSessionId
  } = deps
  const clock = deps.clock ?? defaultClock()
  const log = deps.log ?? noopLog

  const reports = []
  const busyRecords = []
  const taskLocks = new Map()
  // Locally authoritative "this session is over" set: never trust only the
  // injected port's view when deciding whether a session is still active.
  const finishedSessions = new Set()

  // `agentDefaultModel` is accepted for wiring completeness but deliberately
  // never read: the default model may be paid and is not a fallback.
  void agentDefaultModel

  function now() {
    return clock.now()
  }

  function recordReport(task, phase, detail = {}) {
    const entry = { taskId: task?.id ?? null, phase, at: now(), ...detail }
    reports.push(entry)
    if (typeof reportPort === 'function') {
      try {
        reportPort(entry)
      } catch (error) {
        log.warn?.('session-orchestrator: report port failed', normalizeError(error))
      }
    }
    return entry
  }

  function recordBusy(session, reason) {
    const entry = {
      sessionId: session?.sessionId ?? session?.session?.id ?? null,
      taskId: session?.taskId ?? null,
      at: now(),
      reason: String(reason)
    }
    busyRecords.push(entry)
    log.warn?.('session-orchestrator: refusing a user-operated session', entry)
    return entry
  }

  // Serialize every lifecycle mutation per task id.
  async function withTaskLock(taskId, fn) {
    const previous = taskLocks.get(taskId) ?? Promise.resolve()
    let release
    const current = new Promise((resolve) => {
      release = resolve
    })
    const chained = previous.then(() => current)
    taskLocks.set(taskId, chained)
    await previous.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
      if (taskLocks.get(taskId) === chained) taskLocks.delete(taskId)
    }
  }

  async function findActive(taskId) {
    if (typeof sessions?.findActive !== 'function') return []
    const records = toArray(await sessions.findActive(taskId))
    return records.filter((record) => record
      && !finishedSessions.has(record.sessionId)
      && !['finished', 'cancelled', 'failed'].includes(record.state))
  }

  async function saveRecord(record) {
    if (typeof sessions?.save === 'function') await sessions.save(record)
    return record
  }

  /**
   * Refuse to take or steer a session the user is operating.
   * Records the reason in busyRecords().
   */
  function isUserBusy(session) {
    const busy = Boolean(session)
      && (session.owner === 'user'
        || session.userBusy === true
        || session.userOwned === true
        || session.meta?.userOwned === true
        || session.agent?.meta?.userOwned === true)
    if (busy) {
      recordBusy(session, session.userBusyReason ?? session.reason ?? 'session is operated by the user')
    }
    return busy
  }

  async function resolveAgentForRecord(record) {
    if (record?.agent) return record.agent
    if (typeof agents?.get === 'function') {
      const loaded = agents.get(record.sessionId)
      if (loaded) return loaded
    }
    if (typeof agents?.resume === 'function') {
      const resumed = await agents.resume({ resumeSessionId: record.sessionId })
      const agent = resumed?.agent ?? resumed
      if (agent) return agent
    }
    return undefined
  }

  /** Attach the live Agent to a durable session record. */
  async function hydrateRecord(record) {
    if (!record) return null
    const agent = await resolveAgentForRecord(record)
    return agent ? { ...record, agent } : record
  }

  /** Resolve or create the one conversation for a task. Caller holds the task lock. */
  async function openConversationLocked(task) {
    const active = await findActive(task.id)
    const userOwned = active.filter((record) => isUserBusy(record))
    if (userOwned.length > 0) {
      throw new UserBusy(
        `Task ${task.id} already has an active session owned by the user; refusing to create or steer another`,
        { sessionId: userOwned[0].sessionId, taskId: task.id }
      )
    }
    if (active.length > 0) {
      if (active.length > 1) {
        log.warn?.('session-orchestrator: multiple active sessions for one task; reusing the first', {
          taskId: task.id,
          sessionIds: active.map((record) => record.sessionId)
        })
      }
      const record = active[0]
      const agent = await resolveAgentForRecord(record)
      if (!agent) {
        throw new SessionResumeUnavailable(
          `Task ${task.id} has active session ${record.sessionId} but it could not be resumed; refusing to create a duplicate`,
          { sessionId: record.sessionId, taskId: task.id }
        )
      }
      return { sessionId: record.sessionId, agent, record, reused: true }
    }

    const model = task.model
      ? assertFreeSelection(task.model, task.modelPolicy)
      : await resolveFreeModel(task.modelPolicy ?? {}, llm)
    const sessionId = task.sessionId ?? newSessionId()
    const meta = {
      ...(task.cwd ? { cwd: task.cwd } : {}),
      ...(task.agentPreset ? { agentPreset: task.agentPreset } : {})
    }
    const createOptions = {
      sessionId,
      agentOptions: { provider: model.provider, model: model.model },
      meta,
      ...(task.seedEvents ? { seed: task.seedEvents } : {}),
      setup: async (agentCtx) => {
        if (task.agentPreset && typeof agentPresets?.mount === 'function') {
          await agentPresets.mount(agentCtx, task.agentPreset)
        }
      }
    }
    const handle = await agents.create(createOptions)
    const agent = handle?.agent ?? handle
    if (!agent) throw new Error('agents.create returned no agent')
    const record = {
      sessionId,
      taskId: task.id,
      owner: 'orchestrator',
      state: 'running',
      agent,
      handle,
      model,
      createdAt: now(),
      updatedAt: now()
    }
    await saveRecord(record)
    return { sessionId, agent, handle, record, reused: false }
  }

  async function ensureConversation(task) {
    if (!task?.id) throw new Error('ensureConversation requires task.id')
    return withTaskLock(task.id, () => openConversationLocked(task))
  }

  async function startTeam(agent, { roles, tasks } = {}) {
    if (!agent) throw new Error('startTeam requires the live Lead agent')
    if (!agentTeams) throw new Error('startTeam requires the agentTeams port')
    const normalizedRoles = normalizeRoles(roles)
    const normalizedTasks = orderTasks(normalizeTeamTasks(tasks))

    const existingMembers = typeof agentTeams.listMembers === 'function'
      ? toArray(await agentTeams.listMembers(agent))
      : []
    const memberNames = new Set(existingMembers.map((member) => member?.name).filter(Boolean))
    const existingTasks = typeof agentTeams.listTasks === 'function'
      ? toArray(await agentTeams.listTasks(agent))
      : []
    const taskIds = new Map()
    for (const existing of existingTasks) {
      const localId = taskMarkerId(existing)
      if (localId) taskIds.set(localId, existing.id)
    }

    const members = []
    for (const role of normalizedRoles) {
      if (memberNames.has(role.name)) {
        members.push({ name: role.name, reused: true })
        continue
      }
      const spawned = await agentTeams.spawnTeammate(agent, {
        name: role.name,
        description: role.description,
        prompt: [{ type: 'text', text: role.prompt }],
        context: role.context
      })
      memberNames.add(role.name)
      members.push({ name: role.name, member: spawned?.member ?? spawned, reused: false })
    }

    const created = []
    const reused = []
    for (const task of normalizedTasks) {
      if (taskIds.has(task.id)) {
        reused.push(task.id)
        continue
      }
      const missing = task.blockedBy.filter((dependency) => !taskIds.has(dependency))
      if (missing.length > 0) {
        throw new TeamDagError(
          `Team task '${task.id}' depends on uncreated task(s): ${missing.join(', ')}`,
          'TEAM_DAG_MISSING',
          { taskId: task.id, missing }
        )
      }
      const blockedBy = task.blockedBy.map((dependency) => taskIds.get(dependency))
      const view = await agentTeams.createTask(agent, {
        subject: task.subject,
        description: `${task.description}\n\n${taskMarker(task.id)}`,
        ...(blockedBy.length > 0 ? { blockedBy } : {}),
        ...(task.writeScopes.length > 0 ? { writeScopes: task.writeScopes } : {})
      })
      taskIds.set(task.id, view?.id ?? task.id)
      created.push(task.id)
    }

    return { members, taskIds: Object.fromEntries(taskIds), created, reused }
  }

  async function finishSession(record, reason) {
    if (!record) return
    finishedSessions.add(record.sessionId)
    if (typeof sessions?.flush === 'function' && record.agent?.session) {
      try {
        await sessions.flush(record.agent.session)
      } catch (error) {
        log.warn?.('session-orchestrator: flush failed', normalizeError(error))
      }
    }
    if (typeof sessions?.finish === 'function') {
      await sessions.finish(record.sessionId, { reason, at: now() })
    } else {
      await saveRecord({ ...record, state: 'finished', finishedAt: now(), finishReason: reason })
    }
    const disposable = record.handle?.dispose
      ? record.handle
      : (typeof record.agent?.dispose === 'function' ? record.agent : undefined)
    if (disposable && typeof disposable.dispose === 'function') {
      try {
        await disposable.dispose()
      } catch (error) {
        log.warn?.('session-orchestrator: dispose failed', normalizeError(error))
      }
    }
  }

  async function checkpointAndContinue(task, reason) {
    if (!task?.id) throw new Error('checkpointAndContinue requires task.id')
    return withTaskLock(task.id, async () => {
      const active = (await findActive(task.id)).filter((record) => !isUserBusy(record))
      const previous = await hydrateRecord(active[0] ?? null)
      await finishSession(previous, reason)

      const checkpoint = buildCheckpoint(task, reason, previous)
      if (typeof sessions?.saveCheckpoint === 'function') {
        await sessions.saveCheckpoint(task.id, checkpoint)
      }
      const continuationPrompt = buildContinuationPrompt(checkpoint)
      const opened = await openConversationLocked({
        ...task,
        sessionId: undefined,
        checkpoint,
        model: checkpoint.model ?? task.model
      })
      if (typeof opened.agent?.followup === 'function') {
        opened.agent.followup(makeUserMessage(continuationPrompt, {
          kind: 'continuation',
          taskId: task.id,
          reason: checkpoint.reason
        }))
      }
      return {
        ...opened,
        checkpoint,
        continuationPrompt,
        previousSessionId: previous?.sessionId ?? null
      }
    })
  }

  async function drive(task) {
    if (!task?.id) throw new Error('drive requires task.id')
    let opened
    try {
      opened = await ensureConversation(task)
    } catch (error) {
      if (error instanceof UserBusy || error?.code === 'USER_BUSY') {
        recordReport(task, 'refused', { reason: 'user_busy', sessionId: error.sessionId ?? null })
        return {
          status: 'refused',
          reason: 'user_busy',
          sessionId: error.sessionId ?? null,
          summary: '',
          error: normalizeError(error)
        }
      }
      if (isFreeModelUnavailable(error)) {
        recordReport(task, 'blocked', { reason: 'free_model_unavailable' })
        return {
          status: 'blocked',
          reason: 'free_model_unavailable',
          sessionId: null,
          summary: '',
          error: normalizeError(error)
        }
      }
      throw error
    }

    const { agent, sessionId, record, reused } = opened
    if (isUserBusy(record)) {
      recordReport(task, 'refused', { reason: 'user_busy', sessionId })
      return { status: 'refused', reason: 'user_busy', sessionId, summary: '', error: null }
    }
    if (typeof agent.followup !== 'function' || typeof agent.whenIdle !== 'function') {
      throw new Error('the agent port must provide followup() and whenIdle()')
    }
    recordReport(task, 'dispatched', { sessionId, reused })
    agent.followup(makeUserMessage(task.continuationPrompt ?? task.prompt ?? '', {
      kind: 'directwork',
      taskId: task.id
    }))

    let outcome
    try {
      outcome = await agent.whenIdle()
    } catch (error) {
      outcome = { status: 'interrupted', error: normalizeError(error) }
    }
    const classified = classifyOutcome(outcome, agent)

    if (classified.continuationReason) {
      const continued = await checkpointAndContinue(task, classified.continuationReason)
      recordReport(task, 'continued', {
        reason: classified.continuationReason,
        fromSessionId: sessionId,
        toSessionId: continued.sessionId
      })
      return {
        status: 'continued',
        reason: classified.continuationReason,
        sessionId: continued.sessionId,
        previousSessionId: sessionId,
        summary: classified.summary,
        checkpoint: continued.checkpoint,
        error: null
      }
    }

    if (record) {
      if (classified.status === 'succeeded') finishedSessions.add(sessionId)
      await saveRecord({
        ...record,
        state: classified.status === 'succeeded' ? 'finished' : 'idle',
        updatedAt: now(),
        lastOutcome: classified.status
      })
    }
    recordReport(task, classified.status, {
      sessionId,
      reason: classified.reason,
      summary: classified.summary,
      error: classified.error
    })
    return {
      status: classified.status,
      reason: classified.reason,
      sessionId,
      summary: classified.summary,
      error: classified.error
    }
  }

  return {
    resolveFreeModel: (policy, llmOverride) => resolveFreeModel(policy, llmOverride ?? llm),
    ensureConversation,
    isUserBusy,
    startTeam,
    checkpointAndContinue,
    drive,
    reports: () => reports.map((entry) => ({ ...entry })),
    busyRecords: () => busyRecords.map((entry) => ({ ...entry }))
  }
}
