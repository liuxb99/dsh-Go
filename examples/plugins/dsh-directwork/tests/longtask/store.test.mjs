// Unit tests for lib/store.js: single-writer key semantics, the storageDomain
// adapter, and the durable local fallback.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  FileTable,
  MemoryTable,
  Store,
  createDomainStore,
  createFileStore,
  createMemoryStore,
  openStore,
} from '../../lib/store.js';

test('updates of one key are serialized: 50 concurrent increments reach 50', async () => {
  const store = createMemoryStore();
  await Promise.all(Array.from({ length: 50 }, () => store.update('counter', (value) => (value ?? 0) + 1)));
  assert.equal(await store.get('counter'), 50);
});

test('different keys mutate independently', async () => {
  const store = createMemoryStore();
  await Promise.all([
    store.update('a', () => 'A'),
    store.update('b', () => 'B'),
    store.update('a', (value) => `${value}!`),
  ]);
  assert.equal(await store.get('a'), 'A!');
  assert.equal(await store.get('b'), 'B');
});

test('compareAndSet is create-only for undefined and rejects a stale expectation', async () => {
  const store = createMemoryStore();
  assert.equal(await store.compareAndSet('k', undefined, { v: 1 }), true);
  assert.equal(await store.compareAndSet('k', undefined, { v: 2 }), false);
  assert.equal(await store.compareAndSet('k', { v: 1 }, { v: 3 }), true);
  assert.deepEqual(await store.get('k'), { v: 3 });
});

test('values are cloned on the way in and out', async () => {
  const store = createMemoryStore();
  const value = { nested: { n: 1 } };
  await store.set('k', value);
  value.nested.n = 99;
  const read = await store.get('k');
  assert.equal(read.nested.n, 1);
  read.nested.n = 42;
  assert.equal((await store.get('k')).nested.n, 1);
});

test('list(prefix) is sorted and only includes matching keys', async () => {
  const store = createMemoryStore();
  await store.set('task:b', 2);
  await store.set('task:a', 1);
  await store.set('other', 3);
  assert.deepEqual((await store.list('task:')).map((entry) => entry.key), ['task:a', 'task:b']);
});

test('createDomainStore adapts a storageDomain table', async () => {
  const tables = new Map();
  const domain = {
    table(name) {
      if (!tables.has(name)) tables.set(name, new MemoryTable());
      return tables.get(name);
    },
  };
  const store = createDomainStore(domain, 'longtask', { writerId: 'agent-e' });
  assert.ok(store instanceof Store);
  await store.set('k', { hello: 'world' });
  assert.deepEqual(await store.get('k'), { hello: 'world' });
  // A second Store over the same domain table sees the same data.
  const again = createDomainStore(domain, 'longtask');
  assert.deepEqual(await again.get('k'), { hello: 'world' });
});

test('openStore prefers storageDomain, falls back to a durable file, then memory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store-'));
  const domain = { table: (name) => new MemoryTable() };
  const fromDomain = openStore({ domain, tableName: 't', fallbackDir: dir });
  await fromDomain.set('k', 'domain');
  assert.equal(await fromDomain.get('k'), 'domain');

  const throwingDomain = { table() { throw new Error('no storageDomain'); } };
  const fromFile = openStore({ domain: throwingDomain, tableName: 't', fallbackDir: dir });
  await fromFile.set('k', 'file');
  // A new instance reads the same JSON file: the fallback is durable.
  const reread = openStore({ tableName: 't', fallbackDir: dir });
  assert.equal(await reread.get('k'), 'file');

  const memory = openStore({ tableName: 't' });
  await memory.set('k', 'memory');
  assert.equal(await memory.get('k'), 'memory');
});

test('FileTable persists put/delete and rejects a missing-key update', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-filetable-'));
  const table = new FileTable(dir, 't');
  await table.put('a', { n: 1 });
  await table.put('b', 2);
  assert.deepEqual([...(await table.entries())].sort(), [['a', { n: 1 }], ['b', 2]]);
  assert.equal(await table.delete('a'), true);
  assert.equal(await table.delete('a'), false);
  const reread = new FileTable(dir, 't');
  assert.equal(await reread.get('a'), undefined);
  assert.equal(await reread.get('b'), 2);
  await assert.rejects(() => reread.update('missing', () => 1), /missing-key/);
});

test('createFileStore survives concurrent writes of different keys', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-filestore-'));
  const store = createFileStore(dir, 't');
  await Promise.all(Array.from({ length: 20 }, (_, index) => store.set(`k${index}`, index)));
  const reread = createFileStore(dir, 't');
  const entries = await reread.list('k');
  assert.equal(entries.length, 20);
  assert.equal(entries.find((entry) => entry.key === 'k19').value, 19);
});
