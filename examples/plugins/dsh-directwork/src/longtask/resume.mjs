// Resume policy for a durable long-running round.
//
// `decideResume(checkpoint, runtimeState)` is a pure function: it never reads
// the clock, never touches the filesystem, and never mutates its inputs. The
// same inputs always produce the same decision, which is what makes replay
// after a restart idempotent.
//
// runtimeState shape (all fields optional, safe defaults):
//   {
//     now,                                  // epoch ms; defaults to checkpoint.createdAt
//     terminal,                             // true when the goal is done/cancelled
//     engine: { status: 'online'|'restarting'|'offline', restarted?: boolean },
//     session: { id, exists, status: 'idle'|'running'|'missing', owner: 'plugin'|'user'|'unknown' },
//     lease: { held, owner, expiresAt },     // coordinator lease for this round
//     model: { errorCode, message, attempts, retryAfterMs },
//     context: { used, limit, exhausted }
//   }

import { validateCheckpoint } from './checkpoint.mjs';

export const RESUME_ACTIONS = Object.freeze(['resume-session', 'new-session', 'wait', 'blocked']);

export const DEFAULT_RESUME_POLICY = Object.freeze({
  maxModelRetries: 5,
  baseBackoffMs: 2_000,
  maxBackoffMs: 60_000,
  handoffMaxChars: 4_000,
});

/** Model failures worth retrying with backoff, then a fresh session. */
const RETRYABLE_MODEL_CODES = new Set([
  'RATE_LIMIT',
  'QUOTA',
  'ACCOUNT_QUOTA',
  'OVERLOADED',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
  'EMPTY_RESPONSE',
]);

/** A context-limit failure can never be fixed by retrying the same session. */
const CONTEXT_MODEL_CODES = new Set([
  'CONTEXT_TOO_LONG',
  'CONTEXT_LENGTH_EXCEEDED',
  'CONTEXT_EXHAUSTED',
  'MAX_TOKENS',
]);

/** Failures that need a human (credentials, bad request, unknown model). */
const PERMANENT_MODEL_CODES = new Set([
  'AUTH',
  'AUTHENTICATION',
  'PERMISSION',
  'INVALID_REQUEST',
  'MODEL_NOT_FOUND',
  'UNSUPPORTED',
]);

export function isRetryableModelCode(code) {
  return typeof code === 'string' && RETRYABLE_MODEL_CODES.has(code.toUpperCase());
}

export function isContextModelCode(code) {
  return typeof code === 'string' && CONTEXT_MODEL_CODES.has(code.toUpperCase());
}

export function isPermanentModelCode(code) {
  return typeof code === 'string' && PERMANENT_MODEL_CODES.has(code.toUpperCase());
}

/** Exponential backoff with a hard cap; deterministic (no jitter by default). */
export function backoffDelay(attempt, policy = DEFAULT_RESUME_POLICY) {
  const settings = { ...DEFAULT_RESUME_POLICY, ...policy };
  const safeAttempt = Math.max(0, Math.floor(Number(attempt) || 0));
  return Math.min(settings.baseBackoffMs * (2 ** safeAttempt), settings.maxBackoffMs);
}

function clip(text, max) {
  const value = String(text ?? '');
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 3))}...`;
}

function listBlock(items, maxItems = 12) {
  if (!Array.isArray(items) || items.length === 0) return '- (none)';
  const shown = items.slice(0, maxItems).map(item => `- ${clip(item, 200)}`);
  if (items.length > maxItems) shown.push(`- ... ${items.length - maxItems} more`);
  return shown.join('\n');
}

/**
 * Build the bounded handoff prompt for the next attempt. It always says which
 * round is being recovered so a resumed session cannot silently start a
 * duplicate attempt.
 */
export function buildHandoffPrompt(checkpoint, decision, policy = DEFAULT_RESUME_POLICY) {
  const settings = { ...DEFAULT_RESUME_POLICY, ...policy };
  const contextLine = checkpoint.context
    ? `${checkpoint.context.used}/${checkpoint.context.limit} (${checkpoint.context.reason || 'unknown'})`
    : 'unknown';
  const errorLine = checkpoint.lastError
    ? `${checkpoint.lastError.code}: ${checkpoint.lastError.message}`
    : 'none';
  const header = decision.action === 'new-session'
    ? 'Start a NEW session for the SAME round. Do not restart the round from scratch.'
    : decision.action === 'resume-session'
      ? 'Resume the EXISTING session for this round. Do not start a second attempt.'
      : decision.action === 'wait'
        ? 'Do not start work yet; wait for the recorded condition to clear.'
        : 'Stop autonomous work and report to a human.';

  const body = [
    header,
    '',
    `Round: ${checkpoint.round}   Task: ${checkpoint.taskId}`,
    `Goal: ${clip(checkpoint.goal, 500)}`,
    `Git: branch ${checkpoint.git.branch} at ${checkpoint.git.head}`,
    `Previous session: ${checkpoint.sessionId ?? '(none)'}`,
    `Context: ${contextLine}`,
    `Last error: ${errorLine}`,
    `Decision: ${decision.action} (${decision.reason})`,
    '',
    'Plan:',
    listBlock(checkpoint.plan, 10),
    '',
    'Completed (do NOT repeat these):',
    listBlock(checkpoint.completed, 15),
    '',
    `Next step: ${checkpoint.next ?? '(none recorded)'}`,
    '',
    'Rules for this attempt:',
    '1. This is a recovery of the same round, never a parallel or duplicate round.',
    '2. Read the git state before writing: if the branch already contains a step, skip it.',
    '3. Keep the same acceptance criteria; do not widen scope.',
    '4. Write a new checkpoint before committing or releasing the lease.',
    '5. If a step needs a human decision, stop and report it instead of guessing.',
  ].join('\n');

  return clip(body, settings.handoffMaxChars);
}

function decision(action, reason, checkpoint, runtimeState, policy, extra = {}) {
  const base = { action, reason };
  const full = { ...base, ...extra };
  return {
    ...full,
    handoffPrompt: buildHandoffPrompt(checkpoint, full, policy),
  };
}

/**
 * Decide what to do with a checkpoint after a failure, a context exhaustion,
 * an engine restart, or a plain interruption.
 *
 * Transition order (first match wins):
 *   1. invalid checkpoint            -> blocked
 *   2. terminal goal                 -> blocked
 *   3. user-owned running session    -> wait (never interrupt a human)
 *   4. lease held by another device  -> blocked (never duplicate the round)
 *   5. engine offline                -> wait
 *   6. context exhausted             -> new-session
 *   7. model error:
 *        context-limit code         -> new-session
 *        retryable, attempts left   -> wait (backoff)
 *        retryable, no attempts     -> new-session
 *        permanent                  -> blocked
 *   8. engine restarted              -> resume-session (or new-session if gone)
 *   9. session missing               -> new-session
 *  10. otherwise                     -> resume-session
 *
 * @param {object} checkpoint
 * @param {object} runtimeState
 * @param {object} policy
 * @returns {{action: string, reason: string, handoffPrompt: string,
 *   retryAfterMs?: number, attempt?: number, sessionId?: string|null}}
 */
export function decideResume(checkpoint, runtimeState = {}, policy = {}) {
  const settings = { ...DEFAULT_RESUME_POLICY, ...policy };
  const validation = validateCheckpoint(checkpoint);
  if (!validation.ok) {
    return {
      action: 'blocked',
      reason: 'checkpoint-invalid',
      handoffPrompt: `Stop: the checkpoint is invalid (${validation.errors.slice(0, 3).join('; ')}). A human must repair or discard it.`,
    };
  }
  const state = runtimeState ?? {};
  const engine = state.engine ?? {};
  const session = state.session ?? {};
  const model = state.model ?? {};
  const lease = state.lease ?? {};
  const context = state.context ?? {};

  if (state.terminal === true) {
    return decision('blocked', 'terminal', checkpoint, state, settings);
  }

  if (session.owner === 'user' && session.status === 'running') {
    return decision('wait', 'user-owned-session', checkpoint, state, settings);
  }

  if (lease.held === false && typeof lease.owner === 'string' && lease.owner !== '' && lease.owner !== 'self') {
    return decision('blocked', 'lease-held-by-other-device', checkpoint, state, settings);
  }

  if (engine.status === 'offline') {
    return decision('wait', 'engine-offline', checkpoint, state, settings);
  }

  const used = Number.isFinite(context.used) ? context.used : checkpoint.context.used;
  const limit = Number.isFinite(context.limit) ? context.limit : checkpoint.context.limit;
  const exhausted = context.exhausted === true
    || (Number.isFinite(used) && Number.isFinite(limit) && limit > 0 && used >= limit);
  if (exhausted) {
    return decision('new-session', 'context-exhausted', checkpoint, state, settings);
  }

  const code = typeof model.errorCode === 'string' ? model.errorCode.toUpperCase() : null;
  if (code !== null) {
    if (isContextModelCode(code)) {
      return decision('new-session', 'context-limit-error', checkpoint, state, settings);
    }
    if (isRetryableModelCode(code)) {
      const attempt = Math.max(0, Math.floor(Number(model.attempts) || 0));
      if (attempt < settings.maxModelRetries) {
        const retryAfterMs = Number.isFinite(model.retryAfterMs)
          ? Math.max(0, model.retryAfterMs)
          : backoffDelay(attempt, settings);
        return decision('wait', 'model-retry-backoff', checkpoint, state, settings, {
          retryAfterMs,
          attempt,
        });
      }
      return decision('new-session', 'model-retries-exhausted', checkpoint, state, settings, { attempt });
    }
    if (isPermanentModelCode(code)) {
      return decision('blocked', 'model-permanent-error', checkpoint, state, settings);
    }
    // Unknown error code: retry a bounded number of times, then start fresh.
    const attempt = Math.max(0, Math.floor(Number(model.attempts) || 0));
    if (attempt < settings.maxModelRetries) {
      return decision('wait', 'model-unknown-error-retry', checkpoint, state, settings, {
        retryAfterMs: Number.isFinite(model.retryAfterMs)
          ? Math.max(0, model.retryAfterMs)
          : backoffDelay(attempt, settings),
        attempt,
      });
    }
    return decision('new-session', 'model-unknown-error-exhausted', checkpoint, state, settings, { attempt });
  }

  if (engine.restarted === true) {
    if (session.exists === false || session.status === 'missing') {
      return decision('new-session', 'engine-restart-no-session', checkpoint, state, settings);
    }
    return decision('resume-session', 'engine-restart-recover-round', checkpoint, state, settings, {
      sessionId: checkpoint.sessionId,
    });
  }

  if (session.exists === false || session.status === 'missing') {
    return decision('new-session', 'session-missing', checkpoint, state, settings);
  }

  return decision('resume-session', 'continue-next-step', checkpoint, state, settings, {
    sessionId: checkpoint.sessionId,
  });
}

/**
 * Stable key for deduplicating one decision. Two decisions for the same
 * checkpoint and the same observed state must not be applied twice.
 */
export function decisionKey(checkpoint, runtimeState = {}) {
  const state = runtimeState ?? {};
  const parts = [
    checkpoint.taskId,
    checkpoint.round,
    checkpoint.createdAt,
    checkpoint.git?.head ?? '',
    state.engine?.restarted === true ? 'restarted' : state.engine?.status ?? 'online',
    state.session?.status ?? 'unknown',
    state.model?.errorCode ?? '',
    state.model?.attempts ?? 0,
    state.context?.exhausted === true ? 'exhausted' : '',
  ];
  return parts.join('|');
}
