import test from 'node:test';
import assert from 'node:assert/strict';

import { CHECKPOINT_VERSION } from '../../src/longtask/checkpoint.mjs';
import {
  DEFAULT_RESUME_POLICY,
  RESUME_ACTIONS,
  backoffDelay,
  buildHandoffPrompt,
  decideResume,
  decisionKey,
} from '../../src/longtask/resume.mjs';

function checkpoint(overrides = {}) {
  return {
    version: CHECKPOINT_VERSION,
    taskId: 't5-r01-e',
    round: 2,
    goal: 'Survive context exhaustion, model errors and engine restart without duplicate work.',
    plan: ['audit', 'checkpoint', 'resume', 'tests', 'report'],
    completed: ['audit', 'checkpoint'],
    next: 'resume',
    git: { branch: 'rd/e-longtask', head: 'abc1234' },
    sessionId: 'session-42',
    lastError: null,
    context: { used: 40_000, limit: 128_000, reason: 'normal' },
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

// ---------------------------------------------------------------------------
// The six transitions
// ---------------------------------------------------------------------------

test('T1 engine restart recovers the SAME round and never duplicates it', () => {
  const result = decideResume(checkpoint(), {
    engine: { status: 'online', restarted: true },
    session: { id: 'session-42', exists: true, status: 'idle', owner: 'plugin' },
  });
  assert.equal(result.action, 'resume-session');
  assert.equal(result.reason, 'engine-restart-recover-round');
  assert.equal(result.sessionId, 'session-42');
  assert.match(result.handoffPrompt, /Round: 2/);
  assert.match(result.handoffPrompt, /Do not start a second attempt/);
  assert.match(result.handoffPrompt, /never a parallel or duplicate round/);
});

test('T2 context exhaustion starts a new session with a bounded handoff', () => {
  const result = decideResume(checkpoint({ context: { used: 128_000, limit: 128_000, reason: 'exhausted' } }), {
    session: { exists: true, status: 'idle', owner: 'plugin' },
  });
  assert.equal(result.action, 'new-session');
  assert.equal(result.reason, 'context-exhausted');
  assert.match(result.handoffPrompt, /Start a NEW session for the SAME round/);
  assert.ok(result.handoffPrompt.length <= DEFAULT_RESUME_POLICY.handoffMaxChars);
});

test('T3 rate limit retries with exponential backoff', () => {
  const first = decideResume(checkpoint(), {
    session: { exists: true, status: 'idle', owner: 'plugin' },
    model: { errorCode: 'RATE_LIMIT', message: '429', attempts: 0 },
  });
  assert.equal(first.action, 'wait');
  assert.equal(first.reason, 'model-retry-backoff');
  assert.equal(first.retryAfterMs, DEFAULT_RESUME_POLICY.baseBackoffMs);
  assert.equal(first.attempt, 0);

  const third = decideResume(checkpoint(), {
    session: { exists: true, status: 'idle', owner: 'plugin' },
    model: { errorCode: 'RATE_LIMIT', message: '429', attempts: 3 },
  });
  assert.equal(third.retryAfterMs, DEFAULT_RESUME_POLICY.baseBackoffMs * 8);
  assert.equal(backoffDelay(50), DEFAULT_RESUME_POLICY.maxBackoffMs);
});

test('T4 rate limit after the retry budget starts a new session', () => {
  const result = decideResume(checkpoint(), {
    session: { exists: true, status: 'idle', owner: 'plugin' },
    model: { errorCode: 'RATE_LIMIT', message: '429', attempts: DEFAULT_RESUME_POLICY.maxModelRetries },
  });
  assert.equal(result.action, 'new-session');
  assert.equal(result.reason, 'model-retries-exhausted');
});

test('T5 a user-owned running session is never interrupted', () => {
  const result = decideResume(checkpoint(), {
    session: { id: 'session-42', exists: true, status: 'running', owner: 'user' },
    model: { errorCode: 'RATE_LIMIT', attempts: 0 },
  });
  assert.equal(result.action, 'wait');
  assert.equal(result.reason, 'user-owned-session');
  assert.match(result.handoffPrompt, /wait for the recorded condition/);
});

test('T6 a permanent model error blocks for a human', () => {
  const result = decideResume(checkpoint(), {
    session: { exists: true, status: 'idle', owner: 'plugin' },
    model: { errorCode: 'AUTH', message: 'invalid api key', attempts: 0 },
  });
  assert.equal(result.action, 'blocked');
  assert.equal(result.reason, 'model-permanent-error');
  assert.match(result.handoffPrompt, /report to a human/);
});

// ---------------------------------------------------------------------------
// Guard rails around the six transitions
// ---------------------------------------------------------------------------

test('a lease owned by another device blocks instead of duplicating the round', () => {
  const result = decideResume(checkpoint(), {
    lease: { held: false, owner: 'device-b' },
    session: { exists: true, status: 'idle', owner: 'plugin' },
  });
  assert.equal(result.action, 'blocked');
  assert.equal(result.reason, 'lease-held-by-other-device');
});

test('an offline engine waits instead of burning the retry budget', () => {
  const result = decideResume(checkpoint(), { engine: { status: 'offline' } });
  assert.equal(result.action, 'wait');
  assert.equal(result.reason, 'engine-offline');
});

test('a missing session after restart starts a new session', () => {
  const result = decideResume(checkpoint(), {
    engine: { status: 'online', restarted: true },
    session: { exists: false, status: 'missing', owner: 'unknown' },
  });
  assert.equal(result.action, 'new-session');
  assert.equal(result.reason, 'engine-restart-no-session');
});

test('a context-limit model error always starts a new session', () => {
  const result = decideResume(checkpoint(), {
    session: { exists: true, status: 'idle', owner: 'plugin' },
    model: { errorCode: 'CONTEXT_TOO_LONG', message: 'too long', attempts: 0 },
  });
  assert.equal(result.action, 'new-session');
  assert.equal(result.reason, 'context-limit-error');
});

test('an invalid checkpoint blocks and explains why', () => {
  const result = decideResume({ version: 2, taskId: '' }, {});
  assert.equal(result.action, 'blocked');
  assert.equal(result.reason, 'checkpoint-invalid');
  assert.match(result.handoffPrompt, /checkpoint is invalid/);
});

test('a terminal goal blocks', () => {
  const result = decideResume(checkpoint(), { terminal: true });
  assert.equal(result.action, 'blocked');
  assert.equal(result.reason, 'terminal');
});

test('the default path resumes the session and keeps the next step', () => {
  const result = decideResume(checkpoint(), {
    session: { exists: true, status: 'idle', owner: 'plugin' },
  });
  assert.equal(result.action, 'resume-session');
  assert.equal(result.reason, 'continue-next-step');
  assert.match(result.handoffPrompt, /Next step: resume/);
});

// ---------------------------------------------------------------------------
// Purity and idempotent replay
// ---------------------------------------------------------------------------

test('the decision is pure: frozen inputs, deterministic output, no mutation', () => {
  const ckpt = deepFreeze(checkpoint());
  const state = deepFreeze({
    engine: { status: 'online', restarted: true },
    session: { exists: true, status: 'idle', owner: 'plugin' },
  });
  const first = decideResume(ckpt, state);
  const second = decideResume(ckpt, state);
  assert.deepEqual(first, second);
  assert.equal(first.action, 'resume-session');
});

test('replaying the same observed state yields one stable decision key', () => {
  const ckpt = checkpoint();
  const state = {
    engine: { status: 'online', restarted: true },
    session: { exists: true, status: 'idle', owner: 'plugin' },
  };
  const keys = new Set([decisionKey(ckpt, state), decisionKey(ckpt, state), decisionKey(ckpt, state)]);
  assert.equal(keys.size, 1);
  const changed = decisionKey(ckpt, { ...state, model: { errorCode: 'RATE_LIMIT' } });
  assert.notEqual(changed, [...keys][0]);
});

test('every decision returns one of the four documented actions', () => {
  const cases = [
    [{}, {}],
    [{}, { terminal: true }],
    [{}, { engine: { status: 'offline' } }],
    [{}, { model: { errorCode: 'RATE_LIMIT', attempts: 0 } }],
    [{}, { model: { errorCode: 'AUTH' } }],
    [{}, { session: { exists: false } }],
  ];
  for (const [state, extra] of cases) {
    const result = decideResume(checkpoint(), { ...state, ...extra });
    assert.ok(RESUME_ACTIONS.includes(result.action), result.action);
    assert.equal(typeof result.handoffPrompt, 'string');
    assert.ok(result.handoffPrompt.length <= DEFAULT_RESUME_POLICY.handoffMaxChars);
  }
});

test('a very long checkpoint is clipped to the handoff budget', () => {
  const long = checkpoint({
    goal: 'x'.repeat(5000),
    plan: Array.from({ length: 100 }, (_, index) => `${index}: ${'y'.repeat(500)}`),
    completed: Array.from({ length: 100 }, (_, index) => `${index}: ${'z'.repeat(500)}`),
  });
  const prompt = buildHandoffPrompt(long, { action: 'new-session', reason: 'context-exhausted' });
  assert.ok(prompt.length <= DEFAULT_RESUME_POLICY.handoffMaxChars);
  assert.match(prompt, /\.\.\.$/);
});
