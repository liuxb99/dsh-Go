import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_POLL_POLICY,
  OnlineStateMachine,
  backoffDelay,
  clampInt,
  safeToken,
  sanitizeTaskIds,
} from '../../../lib/android/online.js';

test('clampInt clamps and tolerates junk', () => {
  assert.equal(clampInt(5, 0, 4), 4);
  assert.equal(clampInt(-2, 0, 4), 0);
  assert.equal(clampInt('3', 0, 4), 3);
  assert.equal(clampInt('nope', 1, 4), 1);
  assert.equal(clampInt(2.9, 0, 4), 2);
});

test('safeToken rejects secrets and odd shapes', () => {
  assert.equal(safeToken('s24'), 's24');
  assert.equal(safeToken('device-1f3c9a2b'), 'device-1f3c9a2b');
  assert.equal(safeToken('https://example.com'), '');
  assert.equal(safeToken('my-token-abc'), '');
  assert.equal(safeToken('bearer xyz'), '');
  assert.equal(safeToken(''), '');
  assert.equal(safeToken('a'.repeat(60)).length, 60);
  assert.equal(safeToken('a'.repeat(80)), ''); // too long: reject, never truncate
});

test('sanitizeTaskIds dedupes, sorts and bounds', () => {
  assert.deepEqual(sanitizeTaskIds(['b', 'a', 'b']), ['a', 'b']);
  assert.deepEqual(sanitizeTaskIds('not-an-array'), []);
  assert.deepEqual(sanitizeTaskIds(['https://x', 'ok']), ['ok']);
  const many = Array.from({ length: 20 }, (_, i) => `t${String(i).padStart(2, '0')}`);
  assert.equal(sanitizeTaskIds(many).length, DEFAULT_POLL_POLICY.maxActiveTaskIds);
});

test('backoffDelay grows exponentially, caps, and stays jittered', () => {
  const policy = { ...DEFAULT_POLL_POLICY, baseBackoffMs: 1000, maxBackoffMs: 5000, jitter: 0 };
  assert.equal(backoffDelay(1, policy, () => 0.5), 1000);
  assert.equal(backoffDelay(2, policy, () => 0.5), 2000);
  assert.equal(backoffDelay(3, policy, () => 0.5), 4000);
  assert.equal(backoffDelay(4, policy, () => 0.5), 5000);
  assert.equal(backoffDelay(99, policy, () => 0.5), 5000);
  // jitter bounds: +/- 20% of the exponential value
  const lo = backoffDelay(2, DEFAULT_POLL_POLICY, () => 0);
  const hi = backoffDelay(2, DEFAULT_POLL_POLICY, () => 0.999999);
  assert.ok(lo >= 8000 && lo <= 10000, String(lo));
  assert.ok(hi >= 10000 && hi <= 12000, String(hi));
  assert.ok(backoffDelay(0, policy, () => 0) >= 1);
});

test('state machine goes offline with backoff and recovers on reachability', async () => {
  let now = 1_000_000;
  const clock = () => now;
  const sm = new OnlineStateMachine({
    deviceId: 'device-abc',
    node: 'O87',
    clock,
    random: () => 0.5,
    policy: { baseBackoffMs: 1000, maxBackoffMs: 8000, jitter: 0, activeMs: 15000, idleMs: 30000 },
  });

  const down = await sm.tick({ reachable: false });
  assert.equal(down.online, false);
  assert.equal(down.reason, 'network_unreachable');
  assert.equal(down.backoffMs, 1000);
  assert.equal(sm.snapshot.failures, 1);

  now += 1000;
  const down2 = await sm.tick({ reachable: () => false });
  assert.equal(down2.backoffMs, 2000);
  assert.equal(sm.snapshot.failures, 2);

  const up = await sm.tick({ reachable: async () => true, capacity: { free: 2 }, activeTaskIds: ['t2', 't1'] });
  assert.equal(up.online, true);
  assert.equal(up.reason, 'active_poll');
  assert.equal(up.capacityFree, 2);
  assert.equal(up.backoffMs, 0);
  assert.equal(sm.snapshot.failures, 0);
  assert.equal(up.nextPollAt, now + 15000);
});

test('idle cadence is slower than active cadence and shouldPoll follows nextPollAt', async () => {
  let now = 0;
  const sm = new OnlineStateMachine({ deviceId: 'device-abc', clock: () => now });
  const idle = await sm.tick({ reachable: true });
  assert.equal(idle.reason, 'idle_poll');
  assert.equal(idle.nextPollAt, 30000);
  assert.equal(sm.shouldPoll(29999), false);
  assert.equal(sm.shouldPoll(30000), true);
  now = 30000;
  const active = await sm.tick({ reachable: true, activeTaskIds: ['t1'] });
  assert.equal(active.nextPollAt, 45000);
});

test('heartbeat is a single latest-only payload with a revision counter', () => {
  let now = 0;
  const sm = new OnlineStateMachine({ deviceId: 'device-abc', node: 'O87', clock: () => now, engineVersion: '0.2.2-rc.1' });
  const first = sm.heartbeatFor({ capacity: { total: 2, free: 1 }, activeTaskIds: ['t1'] });
  assert.deepEqual(first, {
    deviceId: 'device-abc',
    node: 'O87',
    online: false,
    capacity: { total: 2, free: 1 },
    activeTaskIds: ['t1'],
    engineVersion: '0.2.2-rc.1',
  });
  assert.equal(sm.heartbeatRevision, 1);
  assert.equal(sm.heartbeat, first); // latest only, never an array

  // Unchanged payload within heartbeatMinMs -> suppressed.
  now += 1000;
  assert.equal(sm.heartbeatFor({ capacity: { total: 2, free: 1 }, activeTaskIds: ['t1'] }), null);
  assert.equal(sm.heartbeatRevision, 1);

  // Changed payload -> emitted immediately.
  now += 1000;
  const changed = sm.heartbeatFor({ capacity: { total: 2, free: 0 }, activeTaskIds: ['t1'] });
  assert.equal(changed.capacity.free, 0);
  assert.equal(sm.heartbeatRevision, 2);

  // Same payload after the minimum interval -> re-emitted.
  now += DEFAULT_POLL_POLICY.heartbeatMinMs;
  assert.notEqual(sm.heartbeatFor({ capacity: { total: 2, free: 0 }, activeTaskIds: ['t1'] }), null);
  assert.equal(sm.heartbeatRevision, 3);
});

test('constructor rejects a missing or non-inert deviceId', () => {
  assert.throws(() => new OnlineStateMachine({ deviceId: '' }), TypeError);
  assert.throws(() => new OnlineStateMachine({ deviceId: 'https://evil' }), TypeError);
  assert.doesNotThrow(() => new OnlineStateMachine({ deviceId: 'device-abc' }));
});
