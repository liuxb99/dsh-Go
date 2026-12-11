// Async key-value Store for durable long-task state.
//
// Two adapters share one contract:
//   - createDomainStore(domain, tableName): wraps a DSH `storageDomain` table
//     (`get / entries / put / update / delete`, all synchronous reads and
//     asynchronous writes; see @deepseek-ai/dsh-storage-domain).
//   - createMemoryStore(): an in-memory table with the same shape, for tests.
//
// Single-writer semantics: one Store instance assumes it is the only writer of
// its table inside this Host process. Mutations of one key are serialized by an
// in-process per-key chain, so `update` and `compareAndSet` are atomic per key
// within that process. There is NO cross-process locking: the JSON storage
// backend is last-completion-wins across processes
// (@deepseek-ai/dsh-storage-json README "No cross-process write locking").
// Cross-device coordination must use an external lease (DirectWork), never this
// store alone.
//
// Values are plain JSON-compatible data. They are cloned on the way in and out,
// so a caller mutating a returned object cannot mutate stored state by accident.

import { isDeepStrictEqual } from 'node:util';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Clone a stored value. `undefined` stays `undefined` (an absent key). */
export function cloneValue(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function compareKeys(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Minimal table contract the Store needs.
 * @typedef {object} Table
 * @property {(key: string) => any} get
 * @property {() => Iterable<[string, any]>} entries
 * @property {(key: string, value: any) => Promise<any>} put
 * @property {(key: string) => Promise<any>} delete
 */

/**
 * Single-writer key-value Store over a table.
 */
export class Store {
  /** @type {Table} */
  #table;
  /** Per-key mutation chains: the tail promise of each key. */
  #locks = new Map();

  /**
   * @param {Table} table
   * @param {{ writerId?: string }} [options] - `writerId` is diagnostic only;
   *   the store does not use it to fence writers.
   */
  constructor(table, options = {}) {
    if (table === null || typeof table !== 'object'
      || typeof table.get !== 'function'
      || typeof table.entries !== 'function'
      || typeof table.put !== 'function'
      || typeof table.delete !== 'function') {
      throw new TypeError('Store requires a table with get, entries, put and delete');
    }
    this.#table = table;
    this.writerId = options.writerId;
  }

  /** Run one mutation after every earlier mutation of the same key settled. */
  #withKeyLock(key, operation) {
    const previous = this.#locks.get(key) ?? Promise.resolve();
    const run = previous.then(operation, operation);
    const tail = run.then(() => undefined, () => undefined);
    this.#locks.set(key, tail);
    tail.then(() => {
      if (this.#locks.get(key) === tail) this.#locks.delete(key);
    });
    return run;
  }

  /** Read one key, or `undefined`. */
  async get(key) {
    return cloneValue(await this.#table.get(key));
  }

  /** Whether a key exists. */
  async has(key) {
    return (await this.#table.get(key)) !== undefined;
  }

  /** Write one key. */
  async set(key, value) {
    return this.#withKeyLock(key, async () => {
      await this.#table.put(key, cloneValue(value));
      return cloneValue(value);
    });
  }

  /**
   * Atomic read-modify-write of one key. `fn` may be async and receives the
   * current clone (`undefined` when absent). The result is stored and returned.
   */
  async update(key, fn) {
    if (typeof fn !== 'function') throw new TypeError('update requires a function');
    return this.#withKeyLock(key, async () => {
      const current = await this.#table.get(key);
      const next = await fn(cloneValue(current));
      await this.#table.put(key, cloneValue(next));
      return cloneValue(next);
    });
  }

  /**
   * Atomic compare-and-set on one key. `expected === undefined` means
   * "create only if absent". Returns whether the write happened.
   */
  async compareAndSet(key, expected, next) {
    return this.#withKeyLock(key, async () => {
      const current = await this.#table.get(key);
      if (!isDeepStrictEqual(current, expected)) return false;
      await this.#table.put(key, cloneValue(next));
      return true;
    });
  }

  /** Delete one key; returns whether it existed. */
  async delete(key) {
    return this.#withKeyLock(key, () => this.#table.delete(key));
  }

  /**
   * List `{ key, value }` entries whose key starts with `prefix`, sorted by key.
   */
  async list(prefix = '') {
    if (typeof prefix !== 'string') throw new TypeError('list prefix must be a string');
    const entries = [];
    for (const [key, value] of await this.#table.entries()) {
      if (key.startsWith(prefix)) entries.push({ key, value: cloneValue(value) });
    }
    return entries.sort((a, b) => compareKeys(a.key, b.key));
  }
}

/**
 * In-memory table with the same observable contract as a storageDomain table.
 */
export class MemoryTable {
  #records = new Map();

  get(key) {
    return this.#records.get(key);
  }

  entries() {
    return [...this.#records.entries()];
  }

  keys() {
    return [...this.#records.keys()];
  }

  get size() {
    return this.#records.size;
  }

  async put(key, value) {
    this.#records.set(key, cloneValue(value));
  }

  async delete(key) {
    return this.#records.delete(key);
  }

  /** Mirrors the storageDomain table: update throws when the key is absent. */
  async update(key, fn) {
    if (!this.#records.has(key)) throw new Error(`missing-key: ${key}`);
    const next = await fn(cloneValue(this.#records.get(key)));
    this.#records.set(key, cloneValue(next));
    return cloneValue(next);
  }
}

/** In-memory Store for tests and single-process fallbacks. */
export function createMemoryStore(options = {}) {
  return new Store(new MemoryTable(), options);
}

/**
 * Store over one DSH storageDomain table.
 * @param {{ table: (name: string) => Table }} domain - opened DomainFacility handle
 * @param {string} tableName
 * @param {{ writerId?: string }} [options]
 */
export function createDomainStore(domain, tableName, options = {}) {
  if (domain === null || typeof domain !== 'object' || typeof domain.table !== 'function') {
    throw new TypeError('createDomainStore requires an opened storageDomain handle');
  }
  if (typeof tableName !== 'string' || tableName.length === 0) {
    throw new TypeError('createDomainStore requires a table name');
  }
  return new Store(domain.table(tableName), options);
}

/**
 * Durable local fallback table: one JSON document per table, rewritten
 * atomically (temp file + rename) after every mutation. It has the same
 * observable contract as a storageDomain table, so it can back a Store when
 * `ctx.storageDomain` is not mounted (for example in unit tests or during Host
 * startup before services are ready).
 *
 * Single-writer only: the file is cached in memory and this instance assumes it
 * is the only writer of the file, exactly like the storageDomain adapter.
 */
export class FileTable {
  #file;
  #data;
  #loading;
  #writeChain = Promise.resolve();

  constructor(dir, name) {
    if (typeof dir !== 'string' || dir.length === 0) throw new TypeError('FileTable requires a directory');
    if (typeof name !== 'string' || name.length === 0) throw new TypeError('FileTable requires a table name');
    this.#file = join(dir, `${name}.json`);
  }

  get path() {
    return this.#file;
  }

  async #load() {
    if (this.#data !== undefined) return this.#data;
    if (this.#loading === undefined) {
      this.#loading = (async () => {
        let text;
        try {
          text = await readFile(this.#file, 'utf8');
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          this.#data = {};
          return this.#data;
        }
        const parsed = JSON.parse(text);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error(`corrupt table file: ${this.#file}`);
        }
        this.#data = parsed;
        return this.#data;
      })();
    }
    return this.#loading;
  }

  #flush() {
    const text = `${JSON.stringify(this.#data)}\n`;
    const run = this.#writeChain.then(async () => {
      await mkdir(dirname(this.#file), { recursive: true });
      const tmp = `${this.#file}.${process.pid}.tmp`;
      await writeFile(tmp, text, 'utf8');
      try {
        await rename(tmp, this.#file);
      } catch (error) {
        await unlink(tmp).catch(() => {});
        throw error;
      }
    });
    // Keep the chain alive after a failed write; the caller still sees the error.
    this.#writeChain = run.then(() => undefined, () => undefined);
    return run;
  }

  async get(key) {
    return cloneValue((await this.#load())[key]);
  }

  async entries() {
    return Object.entries(await this.#load()).map(([key, value]) => [key, cloneValue(value)]);
  }

  async put(key, value) {
    (await this.#load())[key] = cloneValue(value);
    await this.#flush();
  }

  async delete(key) {
    const data = await this.#load();
    if (!Object.hasOwn(data, key)) return false;
    delete data[key];
    await this.#flush();
    return true;
  }

  async update(key, fn) {
    const data = await this.#load();
    if (!Object.hasOwn(data, key)) throw new Error(`missing-key: ${key}`);
    const next = await fn(cloneValue(data[key]));
    data[key] = cloneValue(next);
    await this.#flush();
    return cloneValue(next);
  }
}

/** Store backed by a durable local JSON file (fallback when no storageDomain). */
export function createFileStore(dir, tableName, options = {}) {
  return new Store(new FileTable(dir, tableName), options);
}

/**
 * Open the best available Store for one table:
 *   1. `domain` when it exposes `table()` (the real storageDomain),
 *   2. otherwise `fallbackDir` as a durable local JSON file,
 *   3. otherwise an in-memory table (tests only).
 * A domain handle that throws on `table()` degrades to the fallback instead of
 * failing the round.
 */
export function openStore({ domain, tableName, fallbackDir, writerId } = {}) {
  if (typeof tableName !== 'string' || tableName.length === 0) {
    throw new TypeError('openStore requires a table name');
  }
  if (domain !== null && domain !== undefined && typeof domain === 'object' && typeof domain.table === 'function') {
    try {
      return new Store(domain.table(tableName), { writerId });
    } catch (error) {
      if (typeof fallbackDir !== 'string' || fallbackDir.length === 0) throw error;
    }
  }
  if (typeof fallbackDir === 'string' && fallbackDir.length > 0) {
    return createFileStore(fallbackDir, tableName, { writerId });
  }
  return createMemoryStore({ writerId });
}
