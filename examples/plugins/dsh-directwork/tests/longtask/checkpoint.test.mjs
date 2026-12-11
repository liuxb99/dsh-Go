import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CHECKPOINT_VERSION,
  DEFAULT_RETENTION,
  advanceCheckpoint,
  applyRetention,
  checkpointPath,
  deserializeCheckpoint,
  listCheckpoints,
  planRetention,
  readCheckpoint,
  replayCheckpoints,
  serializeCheckpoint,
  validateCheckpoint,
  writeCheckpointAtomic,
} from '../../src/longtask/checkpoint.mjs';

function record(overrides = {}) {
  return {
    version: CHECKPOINT_VERSION,
    taskId: 't5-r01-e',
    round: 1,
    goal: 'Design durable checkpoint/resume for long autonomous R&D rounds.',
    plan: ['audit prior art', 'write checkpoint module', 'write resume policy', 'test'],
    completed: [],
    next: 'write checkpoint module',
    git: { branch: 'rd/e-longtask', head: '2a4cbb6' },
    sessionId: 'session-1',
    lastError: null,
    context: { used: 1000, limit: 128000, reason: 'normal' },
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

test('validate accepts a complete version-1 record', () => {
  const result = validateCheckpoint(record());
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
});

test('validate reports every broken field instead of throwing', () => {
  const bad = record({
    version: 99,
    taskId: '',
    round: 0,
    plan: 'not-a-list',
    git: { branch: 7, head: '' },
    lastError: { code: 'RATE_LIMIT' },
    context: { used: -1, limit: 0, reason: 3 },
    createdAt: 'yesterday',
    extra: true,
  });
  const result = validateCheckpoint(bad);
  assert.equal(result.ok, false);
  const text = result.errors.join('\n');
  for (const expected of [
    'version must be 1',
    'taskId must not be empty',
    'round must be a positive integer',
    'plan must be an array',
    'git.branch must be a string',
    'lastError.message must be a string',
    'context.used must be a non-negative number',
    'context.limit must be a positive number',
    'createdAt must be a non-negative',
    'unknown field: extra',
  ]) {
    assert.match(text, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});

test('serialize is canonical and deserialize round-trips', () => {
  const first = serializeCheckpoint(record());
  const second = serializeCheckpoint(record());
  assert.equal(first, second);
  assert.deepEqual(deserializeCheckpoint(first), record());
  assert.ok(first.endsWith('\n'));
});

test('deserialize rejects corrupt JSON and wrong versions', () => {
  assert.throws(() => deserializeCheckpoint('{not json'), /invalid checkpoint JSON/);
  const wrong = JSON.parse(serializeCheckpoint(record()));
  wrong.version = 2;
  assert.throws(() => deserializeCheckpoint(JSON.stringify(wrong)), /version must be 1/);
});

test('advanceCheckpoint is monotonic: round never decreases, completed dedupes', () => {
  const start = record({ completed: ['a'] });
  const one = advanceCheckpoint(start, {
    round: 3,
    completed: ['a', 'b'],
    next: 'write resume policy',
    context: { used: 5000, reason: 'after-tests' },
  });
  assert.equal(one.round, 3);
  assert.deepEqual(one.completed, ['a', 'b']);
  assert.equal(one.next, 'write resume policy');
  assert.equal(one.context.used, 5000);
  assert.equal(one.context.limit, 128000);
  assert.equal(one.createdAt, start.createdAt);

  const back = advanceCheckpoint(one, { round: 1, completed: ['b', 'c'] });
  assert.equal(back.round, 3);
  assert.deepEqual(back.completed, ['a', 'b', 'c']);
});

test('replayCheckpoints is idempotent for the same history', () => {
  const history = [
    record({ createdAt: 1, completed: ['a'], next: 'b' }),
    record({ createdAt: 2, completed: ['b'], next: 'c', round: 2 }),
    record({ createdAt: 2, completed: ['b'], next: 'c', round: 2 }),
    record({ createdAt: 3, completed: ['c'], next: null, round: 2 }),
  ];
  const once = replayCheckpoints(history);
  const twice = replayCheckpoints([...history, ...history]);
  assert.deepEqual(once, twice);
  assert.equal(once.round, 2);
  assert.deepEqual(once.completed, ['a', 'b', 'c']);
  assert.equal(once.next, null);
  assert.equal(replayCheckpoints([]), null);
});

test('atomic write then read returns the same record; missing file returns null', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ckpt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = checkpointPath(dir, record());
  const result = await writeCheckpointAtomic(file, record());
  assert.ok(result.bytes > 0);
  assert.deepEqual(await readCheckpoint(file), record());
  assert.equal(await readCheckpoint(join(dir, 'missing.json')), null);
  const names = await readdir(dir);
  assert.deepEqual(names, [file.split('/').pop()]);
});

test('a crash-like temp file never replaces a valid checkpoint', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ckpt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = checkpointPath(dir, record());
  await writeCheckpointAtomic(file, record({ round: 1 }));
  await writeFile(join(dir, `.123.${record().createdAt}.junk.tmp`), '{broken');
  const loaded = await readCheckpoint(file);
  assert.equal(loaded.round, 1);
  assert.equal((await listCheckpoints(dir)).length, 1);
});

test('retention keeps the newest N per task and ignores unknown files', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ckpt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = 1_700_000_000_000;
  for (let index = 0; index < 8; index += 1) {
    await writeCheckpointAtomic(
      checkpointPath(dir, record({ round: index + 1, createdAt: base + index * 1000 })),
      record({ round: index + 1, createdAt: base + index * 1000 }),
    );
  }
  await writeFile(join(dir, 'notes.txt'), 'keep me');
  const result = await applyRetention(dir, { maxPerTask: 3, maxAgeMs: 0, maxTotal: 100 }, base + 60_000);
  assert.equal(result.kept, 3);
  assert.equal(result.removed, 5);
  const left = await listCheckpoints(dir);
  assert.deepEqual(left.map(entry => entry.round).sort((a, b) => a - b), [6, 7, 8]);
  assert.deepEqual(await readdir(dir).then(names => names.includes('notes.txt')), true);
});

test('retention drops records older than maxAgeMs', () => {
  const now = 10_000_000;
  const entries = [
    { path: 'new.json', taskId: 'a', round: 2, createdAt: now - 1000 },
    { path: 'old.json', taskId: 'a', round: 1, createdAt: now - DEFAULT_RETENTION.maxAgeMs - 1 },
  ];
  const { keep, remove } = planRetention(entries, DEFAULT_RETENTION, now);
  assert.deepEqual(keep.map(entry => entry.path), ['new.json']);
  assert.deepEqual(remove.map(entry => entry.path), ['old.json']);
});
