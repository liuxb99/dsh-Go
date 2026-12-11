// Continuation of one durable round across context exhaustion or a process
// restart.
//
// The rule this module enforces is invariant 2: a crash/restart never starts a
// second parallel attempt for a non-terminal task. Recovery therefore:
//   1. reads the checkpoint and the previous session record first,
//   2. takes (or reuses) exactly one durable claim for `(projectId, roundId)`,
//   3. decides resume-session / new-session / wait / blocked,
//   4. only then lets the caller open or resume a session.
//
// A duplicate claim is a no-op: it returns the existing record and never bumps
// the fence. Replacing a dead session is an explicit takeover that must name
// the session it expects to replace, so two recoveries racing on the same round
// cannot both win.
//
// Everything here is dependency-free (plain data + a Store), so it is unit
// testable without a DSH host. The caller injects the real session service:
// `planContinuation` never creates a session itself.

import {
  DEFAULT_NEXT_POLICY,
  advanceCheckpoint,
  explainNext,
  loadCheckpoint,
  migrateCheckpoint,
  persistThenRelease,
} from './checkpoint.js';

export const CONTINUATION_ACTIONS = Object.freeze(['resume-session', 'new-session', 'wait', 'blocked']);

export const CONTINUATION_PREFIX = 'continuation:';
export const SESSION_PREFIX = 'session:';

export const DEFAULT_CONTINUATION_POLICY = Object.freeze({
  claimTtlMs: 10 * 60 * 1000,
  handoffMaxChars: 4000,
  renewBeforeMs: 30_000,
});

const MAX_TEXT = 4000;
const MAX_ITEMS = 20;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireText(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value;
}

function requireStore(store) {
  if (store === null || store === undefined || typeof store.update !== 'function'
    || typeof store.get !== 'function' || typeof store.set !== 'function') {
    throw new TypeError('continuation requires a Store with get/set/update');
  }
  return store;
}

function clip(text, max = MAX_TEXT) {
  const value = String(text ?? '');
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 3))}...`;
}

function listBlock(items, { maxItems = MAX_ITEMS, empty = '- (none)' } = {}) {
  if (!Array.isArray(items) || items.length === 0) return empty;
  const shown = items.slice(0, maxItems).map((item) => `- ${clip(item, 200)}`);
  if (items.length > maxItems) shown.push(`- ... ${items.length - maxItems} more`);
  return shown.join('\n');
}

/** Durable key of the single attempt claim for one round. */
export function continuationKey(projectId, roundId, prefix = CONTINUATION_PREFIX) {
  requireText(projectId, 'projectId');
  requireText(roundId, 'roundId');
  return `${prefix}${encodeURIComponent(projectId)}:${encodeURIComponent(roundId)}`;
}

/** Durable key of one session record. */
export function sessionKey(sessionId, prefix = SESSION_PREFIX) {
  requireText(sessionId, 'sessionId');
  return `${prefix}${encodeURIComponent(sessionId)}`;
}

// ---------------------------------------------------------------------------
// Session registry (the "previous session" recovery reads first)
// ---------------------------------------------------------------------------

/**
 * Persist what a session is doing, so a restart can see it before opening a
 * new one. `status` is 'running' | 'idle' | 'missing'; `owner` is
 * 'plugin' | 'user' | 'unknown'.
 */
export async function saveSession(store, session, options = {}) {
  requireStore(store);
  if (!isPlainObject(session)) throw new TypeError('session must be an object');
  const record = {
    id: requireText(session.id, 'session.id'),
    projectId: requireText(session.projectId, 'session.projectId'),
    roundId: requireText(session.roundId, 'session.roundId'),
    attempt: Number.isSafeInteger(session.attempt) && session.attempt >= 1 ? session.attempt : 1,
    status: ['running', 'idle', 'missing'].includes(session.status) ? session.status : 'missing',
    owner: ['plugin', 'user', 'unknown'].includes(session.owner) ? session.owner : 'unknown',
    updatedAt: Number.isSafeInteger(session.updatedAt) ? session.updatedAt : (options.now ?? Date.now()),
  };
  await store.set(sessionKey(record.id, options.prefix ?? SESSION_PREFIX), record);
  return record;
}

/** Read one session record, or null. */
export async function loadSession(store, sessionId, options = {}) {
  requireStore(store);
  const record = await store.get(sessionKey(sessionId, options.prefix ?? SESSION_PREFIX));
  return record ?? null;
}

/** Every known session for one project, newest first. */
export async function listSessions(store, projectId, options = {}) {
  requireStore(store);
  requireText(projectId, 'projectId');
  const entries = await store.list(options.prefix ?? SESSION_PREFIX);
  return entries
    .map((entry) => entry.value)
    .filter((session) => isPlainObject(session) && session.projectId === projectId)
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------------------
// Single attempt claim (duplicate claim is a no-op)
// ---------------------------------------------------------------------------

function normalizeClaimInput(input) {
  if (!isPlainObject(input)) throw new TypeError('claim must be an object');
  return {
    projectId: requireText(input.projectId, 'claim.projectId'),
    roundId: requireText(input.roundId, 'claim.roundId'),
    attempt: Number.isSafeInteger(input.attempt) && input.attempt >= 1 ? input.attempt : 1,
    sessionId: requireText(input.sessionId, 'claim.sessionId'),
    owner: ['plugin', 'user', 'unknown'].includes(input.owner) ? input.owner : 'plugin',
    expectedSessionId: typeof input.expectedSessionId === 'string' && input.expectedSessionId.length > 0
      ? input.expectedSessionId
      : null,
  };
}

/**
 * Claim the one active attempt of a round.
 *
 * - No record: claim it (`claimed: true`).
 * - Same attempt + same session: no-op (`duplicate: true`), the fence is NOT
 *   bumped and the stored record is unchanged.
 * - Active record held by another session: conflict, unless the caller names
 *   that session in `expectedSessionId` (an explicit takeover of a dead
 *   session). A takeover bumps `fence` and records `previousSessionId`.
 * - Expired record: claim it with a bumped fence.
 */
export async function claimContinuation(store, claim, options = {}) {
  requireStore(store);
  const input = normalizeClaimInput(claim);
  const now = options.now ?? Date.now();
  const ttlMs = Number.isSafeInteger(options.ttlMs) && options.ttlMs > 0
    ? options.ttlMs
    : DEFAULT_CONTINUATION_POLICY.claimTtlMs;
  const key = continuationKey(input.projectId, input.roundId, options.prefix ?? CONTINUATION_PREFIX);
  let outcome;
  await store.update(key, (current) => {
    if (current === undefined) {
      const record = {
        projectId: input.projectId,
        roundId: input.roundId,
        attempt: input.attempt,
        sessionId: input.sessionId,
        owner: input.owner,
        fence: 1,
        status: 'active',
        claimedAt: now,
        renewedAt: now,
        expiresAt: now + ttlMs,
      };
      outcome = { claimed: true, duplicate: false, takeover: false, conflict: false, record };
      return record;
    }
    const active = current.status === 'active' && Number.isFinite(current.expiresAt) && current.expiresAt > now;
    if (active && current.sessionId === input.sessionId && current.attempt === input.attempt) {
      outcome = { claimed: false, duplicate: true, takeover: false, conflict: false, record: current };
      return current;
    }
    const canTakeOver = !active
      || (input.expectedSessionId !== null && current.sessionId === input.expectedSessionId);
    if (!canTakeOver) {
      outcome = { claimed: false, duplicate: false, takeover: false, conflict: true, holder: current };
      return current;
    }
    const record = {
      projectId: input.projectId,
      roundId: input.roundId,
      attempt: input.attempt,
      sessionId: input.sessionId,
      owner: input.owner,
      fence: (Number.isSafeInteger(current.fence) ? current.fence : 1) + 1,
      status: 'active',
      claimedAt: now,
      renewedAt: now,
      expiresAt: now + ttlMs,
      previousSessionId: current.sessionId,
    };
    outcome = { claimed: true, duplicate: false, takeover: active, conflict: false, record };
    return record;
  });
  return outcome;
}

/**
 * Renew the claim held by exactly this attempt+session. A stale attempt (the
 * round was reassigned) is rejected, never silently renewed.
 */
export async function renewContinuation(store, claim, options = {}) {
  requireStore(store);
  const input = normalizeClaimInput(claim);
  const now = options.now ?? Date.now();
  const ttlMs = Number.isSafeInteger(options.ttlMs) && options.ttlMs > 0
    ? options.ttlMs
    : DEFAULT_CONTINUATION_POLICY.claimTtlMs;
  const key = continuationKey(input.projectId, input.roundId, options.prefix ?? CONTINUATION_PREFIX);
  let outcome;
  await store.update(key, (current) => {
    if (current === undefined || current.status !== 'active'
      || current.sessionId !== input.sessionId || current.attempt !== input.attempt) {
      outcome = { renewed: false, stale: true, record: current ?? null };
      return current;
    }
    const record = { ...current, renewedAt: now, expiresAt: now + ttlMs };
    outcome = { renewed: true, stale: false, record };
    return record;
  });
  return outcome;
}

/** Release the claim only when it is still held by this attempt+session. */
export async function releaseContinuation(store, claim, options = {}) {
  requireStore(store);
  const input = normalizeClaimInput(claim);
  const now = options.now ?? Date.now();
  const key = continuationKey(input.projectId, input.roundId, options.prefix ?? CONTINUATION_PREFIX);
  let outcome;
  await store.update(key, (current) => {
    if (current === undefined || current.status !== 'active'
      || current.sessionId !== input.sessionId || current.attempt !== input.attempt) {
      outcome = { released: false, stale: true, record: current ?? null };
      return current;
    }
    const record = { ...current, status: 'released', releasedAt: now, expiresAt: now };
    outcome = { released: true, stale: false, record };
    return record;
  });
  return outcome;
}

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------

const CONTEXT_MODEL_CODES = new Set([
  'CONTEXT_TOO_LONG',
  'CONTEXT_LENGTH_EXCEEDED',
  'CONTEXT_EXHAUSTED',
  'MAX_TOKENS',
]);

function isContextError(code) {
  return typeof code === 'string' && CONTEXT_MODEL_CODES.has(code.toUpperCase());
}

/**
 * Pure continuation decision. Inputs are observed data, never services:
 *
 *   {
 *     checkpoint,                  // newest durable checkpoint (may be null)
 *     claim,                       // current claim record (may be null)
 *     runtime: {
 *       now, terminal,
 *       engine:  { status: 'online'|'restarting'|'offline' },
 *       session: { id, exists, status: 'idle'|'running'|'missing', owner },
 *       lease:   { held, owner, expiresAt },   // owner 'self' means ours
 *       context: { used, limit, exhausted },
 *       model:   { errorCode, retryable },
 *       process: { restarted },
 *       newSessionId
 *     }
 *   }
 *
 * Returns { action, reason, sessionId, handoff }. `action` is one of
 * CONTINUATION_ACTIONS.
 */
export function decideContinuation({ checkpoint, claim = null, runtime = {} } = {}) {
  const now = runtime.now ?? Date.now();
  if (checkpoint === null || checkpoint === undefined) {
    return { action: 'blocked', reason: 'no-checkpoint', sessionId: null, handoff: '' };
  }
  let current;
  try {
    current = migrateCheckpoint(checkpoint);
  } catch (error) {
    return { action: 'blocked', reason: `invalid-checkpoint: ${error.message}`, sessionId: null, handoff: '' };
  }

  const base = { sessionId: null, handoff: '' };
  if (runtime.terminal === true) return { ...base, action: 'blocked', reason: 'terminal' };

  const session = runtime.session ?? {
    id: current.sessionId,
    exists: false,
    status: 'missing',
    owner: 'unknown',
  };
  if (session.status === 'running' && session.owner === 'user') {
    return { ...base, action: 'wait', reason: 'user-owned-session' };
  }
  const claimActive = claim !== null && claim !== undefined
    && claim.status === 'active' && Number.isFinite(claim.expiresAt) && claim.expiresAt > now;
  const holderAlive = claimActive && session.exists === true && claim.sessionId !== session.id;
  if (holderAlive) {
    return { ...base, action: 'wait', reason: 'parallel-attempt-blocked' };
  }
  if (runtime.lease?.held === true && runtime.lease.owner !== 'self') {
    return { ...base, action: 'wait', reason: 'lease-held-by-other-device' };
  }
  if (runtime.engine?.status === 'offline') {
    return { ...base, action: 'wait', reason: 'engine-offline' };
  }

  const context = runtime.context ?? {};
  const contextExhausted = context.exhausted === true
    || (Number.isFinite(context.used) && Number.isFinite(context.limit) && context.limit > 0 && context.used >= context.limit)
    || isContextError(runtime.model?.errorCode);
  if (contextExhausted) {
    const sessionId = runtime.newSessionId ?? `session-${current.roundId}-a${current.attempt + 1}`;
    return {
      action: 'new-session',
      reason: 'context-exhausted',
      sessionId,
      handoff: buildContinuationPrompt(current, { action: 'new-session', sessionId }),
    };
  }

  if (session.exists === true && typeof session.id === 'string' && session.id.length > 0) {
    const reason = runtime.process?.restarted === true ? 'restart-resume-prior-session' : 'resume-prior-session';
    return {
      action: 'resume-session',
      reason,
      sessionId: session.id,
      handoff: buildContinuationPrompt(current, { action: 'resume-session', sessionId: session.id }),
    };
  }

  const sessionId = runtime.newSessionId ?? `session-${current.roundId}-a${current.attempt}`;
  return {
    action: 'new-session',
    reason: runtime.process?.restarted === true ? 'restart-session-missing' : 'session-missing',
    sessionId,
    handoff: buildContinuationPrompt(current, { action: 'new-session', sessionId }),
  };
}

/**
 * Bounded handoff prompt for the next session. It always names the round and
 * says that completed work must not be repeated and that a second parallel
 * attempt is forbidden.
 */
export function buildContinuationPrompt(checkpoint, decision = {}, policy = DEFAULT_CONTINUATION_POLICY) {
  const settings = { ...DEFAULT_CONTINUATION_POLICY, ...policy };
  const current = migrateCheckpoint(checkpoint);
  const contextLine = `${current.context.used}/${current.context.limit} (${current.context.reason || 'unknown'})`;
  const errorLine = current.lastError
    ? `${current.lastError.code}: ${current.lastError.message}`
    : 'none';
  const header = decision.action === 'new-session'
    ? 'Start a NEW session for the SAME attempt. Do not start a second parallel attempt.'
    : decision.action === 'resume-session'
      ? 'Resume the EXISTING session for this attempt. Do not start a second parallel attempt.'
      : 'Do not start work; wait for the recorded condition to clear.';
  const lines = [
    header,
    '',
    `Round: ${current.roundId}   Attempt: ${current.attempt}   Project: ${current.projectId}`,
    `Goal: ${clip(current.goal, 500)}`,
    `Git: branch ${current.git.branch} at ${current.git.head}`,
    `Previous session: ${current.sessionId ?? '(none)'} -> ${decision.sessionId ?? '(none)'}`,
    `Context: ${contextLine}`,
    `Last error: ${errorLine}`,
    '',
    'Plan:',
    listBlock(current.plan),
    '',
    'Completed (do NOT repeat these):',
    listBlock(current.completed, { empty: '- (none yet)' }),
    '',
    'Next step:',
    current.next.length > 0 ? `- ${clip(current.next[0], 500)}` : '- (no next step)',
    '',
    'Rules:',
    '- Continue from the checkpoint; never restart the round from scratch.',
    '- One attempt only: if a session already runs this round, resume it.',
    '- Re-read the workspace before acting; the checkpoint is the durable truth.',
  ];
  return clip(lines.join('\n'), settings.handoffMaxChars);
}

// ---------------------------------------------------------------------------
// Orchestration helper (store-only; no session service)
// ---------------------------------------------------------------------------

/**
 * Load the durable state, decide, and take the claim the decision needs.
 * Returns { checkpoint, decision, claim, session } and does NOT open a session.
 * The caller opens/resumes `decision.sessionId` only when `claim.claimed` or
 * `claim.duplicate` is true.
 */
export async function planContinuation(store, projectId, runtime = {}, options = {}) {
  requireStore(store);
  const checkpoint = await loadCheckpoint(store, projectId, options);
  if (checkpoint === null) {
    return {
      checkpoint: null,
      decision: { action: 'blocked', reason: 'no-checkpoint', sessionId: null, handoff: '' },
      claim: null,
      session: null,
    };
  }
  const key = continuationKey(projectId, checkpoint.roundId, options.continuationPrefix ?? CONTINUATION_PREFIX);
  const claim = await store.get(key);
  const prior = checkpoint.sessionId
    ? await loadSession(store, checkpoint.sessionId, { prefix: options.sessionPrefix ?? SESSION_PREFIX })
    : null;
  const session = runtime.session ?? (prior === null ? undefined : {
    id: prior.id,
    exists: prior.status !== 'missing',
    status: prior.status,
    owner: prior.owner,
  });
  const decision = decideContinuation({ checkpoint, claim, runtime: { ...runtime, session } });
  let claimResult = null;
  if (decision.action === 'resume-session' || decision.action === 'new-session') {
    claimResult = await claimContinuation(store, {
      projectId,
      roundId: checkpoint.roundId,
      attempt: checkpoint.attempt,
      sessionId: decision.sessionId,
      expectedSessionId: decision.action === 'new-session'
        ? checkpoint.sessionId ?? (claim?.sessionId ?? null)
        : null,
      owner: 'plugin',
    }, { now: runtime.now, ttlMs: options.claimTtlMs });
  }
  return { checkpoint, decision, claim: claimResult ?? claim, session: session ?? null };
}

/**
 * Finish one round: decide next, then persist the checkpoint BEFORE releasing
 * the lease (invariant 3). On `continue` the checkpoint advances to the next
 * task in `next`, so the following round starts without redoing completed work.
 *
 * @returns {{action, checkpoint, saved}}
 */
export async function finishRound(store, checkpoint, acceptance = {}, options = {}) {
  requireStore(store);
  const now = options.now ?? Date.now();
  const policy = { ...DEFAULT_NEXT_POLICY, ...(options.policy ?? {}) };
  const explained = explainNext(checkpoint, acceptance, policy);
  let next;
  if (explained.action === 'continue') {
    next = advanceToNextTask(checkpoint, {
      now,
      git: options.git,
      sessionId: null,
      goal: options.goal,
    });
    if (next === null) {
      next = advanceCheckpoint(checkpoint, { updatedAt: now, next: [] });
    }
  } else if (explained.action === 'retry') {
    next = advanceCheckpoint(checkpoint, {
      attempt: migrateCheckpoint(checkpoint).attempt + 1,
      updatedAt: now,
      sessionId: null,
      lastError: acceptance.error === undefined ? null : {
        code: String(acceptance.error.code ?? 'RETRY'),
        message: String(acceptance.error.message ?? ''),
        retryable: acceptance.error.retryable === true,
      },
      context: { ...migrateCheckpoint(checkpoint).context, reason: `retry: ${explained.reason}` },
    });
  } else {
    const blocked = explained.action === 'blocked';
    next = advanceCheckpoint(checkpoint, {
      updatedAt: now,
      next: explained.action === 'done' ? [] : migrateCheckpoint(checkpoint).next,
      blockers: blocked
        ? [{
          code: acceptance.error?.code ?? 'ROUND_BLOCKED',
          message: String(acceptance.error?.message ?? explained.reason),
          count: 1,
          lastSeenAt: now,
        }]
        : [],
      context: { ...migrateCheckpoint(checkpoint).context, reason: `${explained.action}: ${explained.reason}` },
      lastError: acceptance.error === undefined ? null : {
        code: String(acceptance.error.code ?? 'ROUND_FAILED'),
        message: String(acceptance.error.message ?? ''),
        retryable: acceptance.error.retryable === true,
      },
    });
  }
  const saved = await persistThenRelease(store, next, options.lease ?? null, {
    now,
    renewBeforeMs: options.renewBeforeMs,
    prefix: options.checkpointPrefix,
    historyLimit: options.historyLimit,
  });
  return { action: explained.action, reason: explained.reason, checkpoint: next, saved };
}

/**
 * Build the checkpoint of the next task of the same project. The remaining
 * `next` list is shifted; completed steps of the finished task are NOT carried
 * over, so the next round cannot skip work by mistake.
 */
export function advanceToNextTask(checkpoint, options = {}) {
  const current = migrateCheckpoint(checkpoint);
  const nextTask = current.next.length > 0 ? current.next[0] : null;
  if (nextTask === null) return null;
  const now = options.now ?? Date.now();
  return migrateCheckpoint({
    version: 2,
    projectId: current.projectId,
    roundId: nextTask,
    attempt: 1,
    goal: options.goal ?? current.goal,
    plan: [nextTask],
    completed: [],
    next: current.next.slice(1),
    blockers: [],
    git: options.git ?? current.git,
    sessionId: options.sessionId ?? null,
    context: { used: 0, limit: current.context.limit, reason: 'next-task' },
    lastError: null,
    createdAt: now,
    updatedAt: now,
  });
}
