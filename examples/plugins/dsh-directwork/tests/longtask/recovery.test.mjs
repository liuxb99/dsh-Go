// Recovery tests: crash recovery, duplicate claim no-op, lease renewal, and
// the next-task decision.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFileStore, createMemoryStore } from '../../lib/store.js';
import {
  decideNext,
  loadCheckpoint,
  persistThenRelease,
  saveCheckpoint,
} from '../../lib/longtask/checkpoint.js';
import {
  advanceToNextTask,
  claimContinuation,
  decideContinuation,
  finishRound,
  planContinuation,
  releaseContinuation,
  renewContinuation,
  saveSession,
} from '../../lib/longtask/continuation.js';

function checkpoint(overrides = {}) {
  return {
    version: 2,
    projectId: 'p1',
    roundId: 't5',
    attempt: 1,
    goal: 'finish recovery',
    plan: ['store', 'checkpoint', 'continuation', 'tests', 'report'],
    completed: ['store', 'checkpoint'],
    next: ['tests', 'report'],
    blockers: [],
    git: { branch: 'rd/e-longtask', head: 'abc1234' },
    sessionId: 's1',
    context: { used: 10, limit: 100, reason: 'normal' },
    lastError: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

test('crash recovery: a new process reads the checkpoint and resumes the prior session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-recovery-'));
  const before = createFileStore(dir, 'longtask');
  await saveCheckpoint(before, checkpoint());
  await saveSession(before, {
    id: 's1', projectId: 'p1', roundId: 't5', attempt: 1, status: 'idle', owner: 'plugin',
  });

  // Simulated crash: a brand new Store instance reads the same files.
  const after = createFileStore(dir, 'longtask');
  const loaded = await loadCheckpoint(after, 'p1');
  assert.deepEqual(loaded, checkpoint());

  const plan = await planContinuation(after, 'p1', { now: 5000, process: { restarted: true } });
  assert.equal(plan.decision.action, 'resume-session');
  assert.equal(plan.decision.sessionId, 's1');
  assert.equal(plan.decision.reason, 'restart-resume-prior-session');
  assert.match(plan.decision.handoff, /Do not start a second parallel attempt/);
  assert.match(plan.decision.handoff, /do NOT repeat/);
  assert.equal(plan.claim.claimed, true);

  // Running recovery again is a duplicate claim: no second attempt, no fence bump.
  const again = await planContinuation(after, 'p1', { now: 5001, process: { restarted: true } });
  assert.equal(again.claim.duplicate, true);
  assert.equal(again.claim.record.fence, plan.claim.record.fence);
});

test('duplicate claim is a no-op; a different session conflicts; an explicit takeover bumps the fence', async () => {
  const store = createMemoryStore();
  const claim = { projectId: 'p1', roundId: 't5', attempt: 1, sessionId: 's1' };
  const first = await claimContinuation(store, claim, { now: 1000 });
  assert.equal(first.claimed, true);
  assert.equal(first.record.fence, 1);

  const duplicate = await claimContinuation(store, claim, { now: 1001 });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.record.fence, 1);

  const conflict = await claimContinuation(store, { ...claim, sessionId: 's2' }, { now: 1002 });
  assert.equal(conflict.conflict, true);

  const takeover = await claimContinuation(
    store,
    { ...claim, sessionId: 's2', expectedSessionId: 's1' },
    { now: 1003 },
  );
  assert.equal(takeover.claimed, true);
  assert.equal(takeover.takeover, true);
  assert.equal(takeover.record.fence, 2);
  assert.equal(takeover.record.previousSessionId, 's1');

  const renewed = await renewContinuation(store, { ...claim, sessionId: 's2' }, { now: 1004, ttlMs: 5000 });
  assert.equal(renewed.renewed, true);
  assert.equal(renewed.record.expiresAt, 6004);

  const stale = await renewContinuation(store, claim, { now: 1005 });
  assert.equal(stale.stale, true);

  const released = await releaseContinuation(store, { ...claim, sessionId: 's2' }, { now: 1006 });
  assert.equal(released.released, true);
});

test('lease renewal happens before persistence, and a failed persist never releases the lease', async () => {
  let renewed = 0;
  let released = 0;
  const lease = {
    expiresAt: 10_000,
    renew: async () => { renewed += 1; },
    release: async () => { released += 1; },
  };
  const store = createMemoryStore();

  await persistThenRelease(store, checkpoint({ updatedAt: 2000 }), lease, { now: 9000, renewBeforeMs: 30_000 });
  assert.equal(renewed, 1);
  assert.equal(released, 1);
  assert.deepEqual(await loadCheckpoint(store, 'p1'), checkpoint({ updatedAt: 2000 }));

  // A lease that is not near expiry is not renewed.
  renewed = 0;
  released = 0;
  await persistThenRelease(store, checkpoint({ updatedAt: 3000 }), { ...lease, expiresAt: 1_000_000 }, { now: 9000 });
  assert.equal(renewed, 0);
  assert.equal(released, 1);

  // Persistence failure keeps the lease so the round cannot be lost.
  renewed = 0;
  released = 0;
  const failingStore = {
    set: async () => { throw new Error('disk full'); },
    list: async () => [],
    delete: async () => {},
  };
  await assert.rejects(
    () => persistThenRelease(failingStore, checkpoint({ updatedAt: 4000 }), lease, { now: 9000 }),
    /disk full/,
  );
  assert.equal(renewed, 1);
  assert.equal(released, 0);
});

test('next task decision: continue, done, retry and blocked', () => {
  const round = checkpoint({ next: ['tests', 'report'] });
  assert.equal(decideNext(round, { passed: true }), 'continue');
  assert.equal(decideNext(checkpoint({ next: [] }), { passed: true }), 'done');
  assert.equal(
    decideNext(round, {
      criteria: [{ criterion: 'tests', status: 'failed' }],
      error: { code: 'RATE_LIMIT', retryable: true },
      retries: 0,
      maxRetries: 2,
    }),
    'retry',
  );
  assert.equal(
    decideNext(round, {
      criteria: [{ criterion: 'tests', status: 'failed' }],
      error: { code: 'RATE_LIMIT', retryable: true },
      retries: 2,
      maxRetries: 2,
    }),
    'blocked',
  );
  assert.equal(decideNext(round, { failed: ['tests'], error: { code: 'AUTH', retryable: false } }), 'blocked');
  assert.equal(decideNext(round, { blocked: 'needs a human' }), 'blocked');
});

test('advancing to the next task resets completed work and shifts the plan', () => {
  const next = advanceToNextTask(checkpoint({ next: ['tests', 'report'] }), { now: 2000 });
  assert.equal(next.roundId, 'tests');
  assert.equal(next.attempt, 1);
  assert.deepEqual(next.plan, ['tests']);
  assert.deepEqual(next.completed, []);
  assert.deepEqual(next.next, ['report']);
  assert.equal(next.createdAt, 2000);
  assert.equal(advanceToNextTask(checkpoint({ next: [] })), null);
});

test('context exhaustion continues in a new session by taking over the dead claim', async () => {
  const store = createMemoryStore();
  await saveCheckpoint(store, checkpoint());
  await saveSession(store, {
    id: 's1', projectId: 'p1', roundId: 't5', attempt: 1, status: 'running', owner: 'plugin',
  });
  const held = await claimContinuation(
    store,
    { projectId: 'p1', roundId: 't5', attempt: 1, sessionId: 's1' },
    { now: 1000 },
  );
  assert.equal(held.claimed, true);

  const plan = await planContinuation(store, 'p1', {
    now: 2000,
    context: { used: 100, limit: 100 },
    session: { id: 's1', exists: true, status: 'running', owner: 'plugin' },
  });
  assert.equal(plan.decision.action, 'new-session');
  assert.equal(plan.decision.reason, 'context-exhausted');
  assert.equal(plan.claim.claimed, true);
  assert.equal(plan.claim.takeover, true);
  assert.equal(plan.claim.record.sessionId, plan.decision.sessionId);
  assert.equal(plan.claim.record.previousSessionId, 's1');
  assert.equal(plan.claim.record.fence, 2);
});

test('a user-owned running session, another device lease, and an offline engine all wait', () => {
  const round = checkpoint();
  assert.equal(
    decideContinuation({
      checkpoint: round,
      runtime: { session: { id: 's1', exists: true, status: 'running', owner: 'user' } },
    }).action,
    'wait',
  );
  assert.equal(
    decideContinuation({
      checkpoint: round,
      runtime: {
        session: { exists: false, status: 'missing' },
        lease: { held: true, owner: 'other-device' },
      },
    }).action,
    'wait',
  );
  assert.equal(
    decideContinuation({
      checkpoint: round,
      runtime: { session: { exists: false, status: 'missing' }, engine: { status: 'offline' } },
    }).action,
    'wait',
  );
});

test('finishRound persists the next-task checkpoint before releasing the lease', async () => {
  const store = createMemoryStore();
  let released = 0;
  const result = await finishRound(store, checkpoint({ next: ['tests'] }), { passed: true }, {
    now: 2000,
    lease: { expiresAt: 1_000_000, release: async () => { released += 1; } },
  });
  assert.equal(result.action, 'continue');
  assert.equal(result.checkpoint.roundId, 'tests');
  assert.equal(released, 1);
  const loaded = await loadCheckpoint(store, 'p1');
  assert.equal(loaded.roundId, 'tests');
  assert.deepEqual(loaded.completed, []);
});
