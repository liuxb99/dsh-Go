import test from 'node:test';
import assert from 'node:assert/strict';

import {
  OnlineStateMachine,
  backoffDelay,
  clampInt,
  safeToken,
  sanitizeTaskIds,
  DEFAULT_POLL_POLICY,
} from '../../lib/android/online.js';

function harness({ policy = {}, random = () => 0.5, deviceId = 'O87-device-1' } = {}) {
  let now = 1_000_000;
  const m = new OnlineStateMachine({
    deviceId,
    engineVersion: '0.2.2-rc.1',
    clock: () => now,
    random,
    policy,
  });
  return {
    m,
    get now() { return now; },
    advance(ms) { now += ms; },
    set(ms) { now = ms; },
  };
}

test('first successful poll is online with active cadence', async () => {
  const h = harness();
  const r = await h.m.tick({ reachable: true, activeTaskIds: ['t1'], capacity: { total: 2, free: 1 } });
  assert.equal(r.online, true);
  assert.equal(r.reason, 'active_poll');
  assert.equal(r.backoffMs, 0);
  assert.equal(r.capacityFree, 1);
  assert.equal(r.nextPollAt, h.now + DEFAULT_POLL_POLICY.activeMs);
});

test('idle poll uses the slower cadence', async () => {
  const h = harness();
  const r = await h.m.tick({ reachable: true, capacity: { total: 2, free: 2 } });
  assert.equal(r.reason, 'idle_poll');
  assert.equal(r.nextPollAt, h.now + DEFAULT_POLL_POLICY.idleMs);
});

test('a failed probe goes offline and backs off exponentially', async () => {
  const h = harness();
  const seen = [];
  for (let i = 0; i < 5; i += 1) {
    const r = await h.m.tick({ reachable: false });
    assert.equal(r.online, false);
    assert.equal(r.reason, 'network_unreachable');
    seen.push(r.backoffMs);
    h.advance(r.backoffMs);
  }
  assert.deepEqual(seen, [5_000, 10_000, 20_000, 40_000, 80_000]);
});

test('airplane mode stays offline and the backoff is capped', async () => {
  const h = harness();
  let r;
  for (let i = 0; i < 20; i += 1) {
    r = await h.m.tick({ reachable: false });
    h.advance(1);
  }
  assert.equal(r.online, false);
  assert.equal(r.backoffMs, DEFAULT_POLL_POLICY.maxBackoffMs);
});

test('jitter keeps the delay inside the configured band', () => {
  const policy = { baseBackoffMs: 10_000, maxBackoffMs: 300_000, jitter: 0.2 };
  assert.equal(backoffDelay(1, policy, () => 0), 8_000);
  assert.equal(backoffDelay(1, policy, () => 0.5), 10_000);
  assert.equal(backoffDelay(1, policy, () => 0.9999), 12_000);
  assert.equal(backoffDelay(99, policy, () => 0.5), 300_000);
});

test('a successful poll resets failures and backoff', async () => {
  const h = harness();
  await h.m.tick({ reachable: false });
  await h.m.tick({ reachable: false });
  const ok = await h.m.tick({ reachable: true });
  assert.equal(ok.online, true);
  assert.equal(ok.backoffMs, 0);
  assert.equal(h.m.snapshot.failures, 0);
});

test('a throwing probe is treated as unreachable, not as a crash', async () => {
  const h = harness();
  const r = await h.m.tick({ reachable: () => { throw new Error('boom'); } });
  assert.equal(r.online, false);
  assert.equal(h.m.snapshot.failures, 1);
});

test('screen-off gap: after a long sleep the next poll is scheduled from now, no catch-up storm', async () => {
  const h = harness();
  await h.m.tick({ reachable: true, activeTaskIds: ['t1'] });
  h.advance(10 * 60_000); // screen off / doze
  assert.equal(h.m.shouldPoll(), true);
  const r = await h.m.tick({ reachable: true, activeTaskIds: ['t1'] });
  assert.equal(r.nextPollAt, h.now + DEFAULT_POLL_POLICY.activeMs);
});

test('shouldPoll respects the injected clock', async () => {
  const h = harness();
  const r = await h.m.tick({ reachable: true });
  assert.equal(h.m.shouldPoll(), false);
  h.advance(r.nextPollAt - h.now);
  assert.equal(h.m.shouldPoll(), true);
});

test('heartbeat payload is bounded, inert and latest-only', async () => {
  const h = harness({ policy: { heartbeatMinMs: 15_000 } });
  await h.m.tick({ reachable: true });
  const ids = Array.from({ length: 20 }, (_, i) => `task-${i}`);
  const first = h.m.heartbeatFor({ capacity: { total: 9, free: -3 }, activeTaskIds: ids });
  assert.deepEqual(Object.keys(first).sort(), ['activeTaskIds', 'capacity', 'deviceId', 'engineVersion', 'node', 'online']);
  assert.equal(first.activeTaskIds.length, 8);
  assert.deepEqual(first.capacity, { total: 4, free: 0 });
  assert.equal(first.deviceId, 'O87-device-1');
  assert.equal(h.m.heartbeatRevision, 1);

  // Same payload, still inside the minimum interval: no new payload.
  assert.equal(h.m.heartbeatFor({ capacity: { total: 9, free: -3 }, activeTaskIds: ids }), null);
  assert.equal(h.m.heartbeatRevision, 1);
  // Still one latest slot.
  assert.equal(h.m.heartbeat.activeTaskIds.length, 8);

  // After the minimum interval the same payload may be sent again.
  h.advance(15_000);
  assert.notEqual(h.m.heartbeatFor({ capacity: { total: 9, free: -3 }, activeTaskIds: ids }), null);
  assert.equal(h.m.heartbeatRevision, 2);
});

test('heartbeat never carries secrets or URLs', async () => {
  const h = harness();
  await h.m.tick({ reachable: true });
  const payload = h.m.heartbeatFor({
    capacity: { total: 1, free: 1 },
    activeTaskIds: ['https://supabase.co/x?token=abc', 'ok-task'],
  });
  const text = JSON.stringify(payload);
  assert.equal(payload.activeTaskIds.includes('https://supabase.co/x?token=abc'), false);
  assert.ok(payload.activeTaskIds.includes('ok-task'));
  assert.equal(/token|secret|supabase|https?:/i.test(text), false);
});

test('constructor rejects a secret-looking or empty device id', () => {
  assert.throws(() => new OnlineStateMachine({ deviceId: '' }), /deviceId/);
  assert.throws(() => new OnlineStateMachine({ deviceId: 'supabase-token-abc' }), /deviceId/);
});

test('clampInt and safeToken are strict', () => {
  assert.equal(clampInt(9, 0, 4), 4);
  assert.equal(clampInt(-1, 0, 4), 0);
  assert.equal(clampInt('x', 0, 4), 0);
  assert.equal(safeToken('a b'), '');
  assert.equal(safeToken('A.b-c_1:2'), 'A.b-c_1:2');
  assert.deepEqual(sanitizeTaskIds(['b', 'a', 'a', null]), ['a', 'b']);
});
