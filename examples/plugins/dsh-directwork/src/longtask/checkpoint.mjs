// Durable round checkpoint for long-running autonomous R&D.
//
// One checkpoint is a small, versioned JSON record that is written atomically
// before a round releases its lease. On restart the plugin reads the newest
// valid record, folds the history, and hands it to `resume.mjs`.
//
// Record shape (version 1):
//   {
//     version, taskId, round, goal, plan[], completed[], next,
//     git: { branch, head }, sessionId,
//     lastError: null | { code, message, retryable? },
//     context: { used, limit, reason },
//     createdAt
//   }
//
// The module is dependency-free (node:fs/promises only) so it can be unit
// tested without a DSH host.

import { open, readdir, readFile, rename, unlink, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const CHECKPOINT_VERSION = 1;

const CHECKPOINT_FIELDS = new Set([
  'version',
  'taskId',
  'round',
  'goal',
  'plan',
  'completed',
  'next',
  'git',
  'sessionId',
  'lastError',
  'context',
  'createdAt',
]);

/** Bounded retention: keep the newest N per task, drop old ones, cap total. */
export const DEFAULT_RETENTION = Object.freeze({
  maxPerTask: 5,
  maxAgeMs: 7 * 24 * 60 * 60 * 1000,
  maxTotal: 200,
});

const MAX_TEXT = 2000;
const MAX_LIST = 200;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function checkText(errors, value, field, { allowEmpty = false, nullable = false } = {}) {
  if (nullable && value === null) return;
  if (typeof value !== 'string') {
    errors.push(`${field} must be a string${nullable ? ' or null' : ''}`);
    return;
  }
  if (!allowEmpty && value.trim() === '') errors.push(`${field} must not be empty`);
  if (value.length > MAX_TEXT) errors.push(`${field} is longer than ${MAX_TEXT} characters`);
}

function checkStringList(errors, value, field) {
  if (!Array.isArray(value)) {
    errors.push(`${field} must be an array of strings`);
    return;
  }
  if (value.length > MAX_LIST) errors.push(`${field} has more than ${MAX_LIST} entries`);
  value.forEach((item, index) => {
    if (typeof item !== 'string') errors.push(`${field}[${index}] must be a string`);
    else if (item.length > MAX_TEXT) errors.push(`${field}[${index}] is too long`);
  });
}

/**
 * Validate a checkpoint record.
 * @returns {{ok: boolean, errors: string[], value: object|null}}
 */
export function validateCheckpoint(record) {
  const errors = [];
  if (!isPlainObject(record)) {
    return { ok: false, errors: ['checkpoint must be an object'], value: null };
  }
  for (const key of Object.keys(record)) {
    if (!CHECKPOINT_FIELDS.has(key)) errors.push(`unknown field: ${key}`);
  }
  if (record.version !== CHECKPOINT_VERSION) {
    errors.push(`version must be ${CHECKPOINT_VERSION}`);
  }
  checkText(errors, record.taskId, 'taskId');
  if (!Number.isInteger(record.round) || record.round < 1) errors.push('round must be a positive integer');
  checkText(errors, record.goal, 'goal');
  checkStringList(errors, record.plan, 'plan');
  checkStringList(errors, record.completed, 'completed');
  if (record.next !== null && record.next !== undefined) checkText(errors, record.next, 'next');
  if (record.next === undefined) errors.push('next is required (string or null)');

  if (!isPlainObject(record.git)) {
    errors.push('git must be an object');
  } else {
    checkText(errors, record.git.branch, 'git.branch');
    checkText(errors, record.git.head, 'git.head');
  }

  checkText(errors, record.sessionId, 'sessionId', { nullable: true });

  if (record.lastError !== null && record.lastError !== undefined) {
    if (!isPlainObject(record.lastError)) {
      errors.push('lastError must be null or an object');
    } else {
      checkText(errors, record.lastError.code, 'lastError.code');
      checkText(errors, record.lastError.message, 'lastError.message', { allowEmpty: true });
      if (record.lastError.retryable !== undefined && typeof record.lastError.retryable !== 'boolean') {
        errors.push('lastError.retryable must be a boolean when present');
      }
      for (const key of Object.keys(record.lastError)) {
        if (!['code', 'message', 'retryable'].includes(key)) errors.push(`unknown field: lastError.${key}`);
      }
    }
  }
  if (record.lastError === undefined) errors.push('lastError is required (object or null)');

  if (!isPlainObject(record.context)) {
    errors.push('context must be an object');
  } else {
    if (!isFiniteNumber(record.context.used) || record.context.used < 0) {
      errors.push('context.used must be a non-negative number');
    }
    if (!isFiniteNumber(record.context.limit) || record.context.limit <= 0) {
      errors.push('context.limit must be a positive number');
    }
    checkText(errors, record.context.reason, 'context.reason', { allowEmpty: true });
  }

  if (!isFiniteNumber(record.createdAt) || record.createdAt < 0) {
    errors.push('createdAt must be a non-negative epoch millisecond number');
  }

  return { ok: errors.length === 0, errors, value: errors.length === 0 ? record : null };
}

/** Validate and throw a TypeError with every problem listed. */
export function assertCheckpoint(record) {
  const result = validateCheckpoint(record);
  if (!result.ok) throw new TypeError(`invalid checkpoint: ${result.errors.join('; ')}`);
  return record;
}

/** Canonical field order, so the same record always serializes to the same bytes. */
export function serializeCheckpoint(record) {
  assertCheckpoint(record);
  const ordered = {
    version: record.version,
    taskId: record.taskId,
    round: record.round,
    goal: record.goal,
    plan: record.plan,
    completed: record.completed,
    next: record.next,
    git: { branch: record.git.branch, head: record.git.head },
    sessionId: record.sessionId,
    lastError: record.lastError === null
      ? null
      : {
        code: record.lastError.code,
        message: record.lastError.message,
        ...(record.lastError.retryable === undefined ? {} : { retryable: record.lastError.retryable }),
      },
    context: {
      used: record.context.used,
      limit: record.context.limit,
      reason: record.context.reason,
    },
    createdAt: record.createdAt,
  };
  return `${JSON.stringify(ordered)}\n`;
}

/** Parse and validate serialized checkpoint text. Throws on corruption. */
export function deserializeCheckpoint(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new TypeError(`invalid checkpoint JSON: ${error.message}`);
  }
  return assertCheckpoint(parsed);
}

/**
 * Monotonic merge of a checkpoint with a patch from a later step.
 * - round never decreases
 * - completed is a set union (no duplicates, original order kept)
 * - createdAt is the original creation time, so replay is stable
 */
export function advanceCheckpoint(record, patch = {}) {
  assertCheckpoint(record);
  const nextCompleted = [...record.completed];
  const seen = new Set(nextCompleted);
  for (const item of patch.completed ?? []) {
    if (!seen.has(item)) {
      seen.add(item);
      nextCompleted.push(item);
    }
  }
  const merged = {
    ...record,
    round: Math.max(record.round, patch.round ?? record.round),
    goal: patch.goal ?? record.goal,
    plan: patch.plan ?? record.plan,
    completed: nextCompleted,
    next: patch.next === undefined ? record.next : patch.next,
    git: patch.git ? { branch: patch.git.branch, head: patch.git.head } : record.git,
    sessionId: patch.sessionId === undefined ? record.sessionId : patch.sessionId,
    lastError: patch.lastError === undefined ? record.lastError : patch.lastError,
    context: patch.context ? { ...record.context, ...patch.context } : record.context,
  };
  return assertCheckpoint(merged);
}

/**
 * Fold a checkpoint history into its final state. Replaying the same history,
 * or replaying it twice, yields the same record (idempotent).
 * @param {object[]} records oldest first
 */
export function replayCheckpoints(records) {
  if (!Array.isArray(records) || records.length === 0) return null;
  let state = assertCheckpoint(records[0]);
  for (let index = 1; index < records.length; index += 1) {
    state = advanceCheckpoint(state, records[index]);
  }
  return state;
}

// ---------------------------------------------------------------------------
// Atomic file persistence
// ---------------------------------------------------------------------------

async function fsyncDirectory(dir) {
  let handle;
  try {
    handle = await open(dir, 'r');
    await handle.sync();
  } catch (error) {
    // Directory fsync is not supported everywhere (e.g. some Windows setups);
    // the rename itself is still atomic on the same filesystem.
    if (!['EINVAL', 'EPERM', 'EISDIR', 'ENOTSUP', 'EBADF'].includes(error.code)) throw error;
  } finally {
    await handle?.close();
  }
}

/**
 * Write a checkpoint atomically: temp file in the same directory, fsync,
 * rename over the target, fsync the directory. A crash leaves either the old
 * file or the new file, never a half-written JSON document.
 */
export async function writeCheckpointAtomic(filePath, record) {
  const text = serializeCheckpoint(record);
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${process.pid}.${record.createdAt}.${Math.random().toString(36).slice(2)}.tmp`);
  let handle;
  try {
    handle = await open(tmp, 'w');
    await handle.writeFile(text, 'utf8');
    await handle.sync();
  } finally {
    await handle?.close();
  }
  try {
    await rename(tmp, filePath);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
  await fsyncDirectory(dir);
  return { path: filePath, bytes: Buffer.byteLength(text, 'utf8') };
}

/** Read and validate one checkpoint file. Missing file returns null. */
export async function readCheckpoint(filePath) {
  let text;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  return deserializeCheckpoint(text);
}

/** Deterministic filename for one checkpoint revision. */
export function checkpointFileName(record) {
  const safe = String(record.taskId).replace(/[^A-Za-z0-9._-]/g, '_');
  return `${safe}.r${record.round}.${record.createdAt}.json`;
}

export function checkpointPath(dir, record) {
  return join(dir, checkpointFileName(record));
}

// ---------------------------------------------------------------------------
// Bounded retention
// ---------------------------------------------------------------------------

/**
 * Pure retention plan.
 * @param {{path: string, taskId: string, round: number, createdAt: number}[]} entries
 * @param {{maxPerTask?: number, maxAgeMs?: number, maxTotal?: number}} policy
 * @param {number} now epoch ms
 * @returns {{keep: object[], remove: object[]}}
 */
export function planRetention(entries, policy = DEFAULT_RETENTION, now = Date.now()) {
  const settings = { ...DEFAULT_RETENTION, ...policy };
  const sorted = [...entries].sort((a, b) => (
    b.createdAt - a.createdAt || b.round - a.round || a.path.localeCompare(b.path)
  ));
  const keep = [];
  const remove = [];
  const perTask = new Map();
  for (const entry of sorted) {
    const count = perTask.get(entry.taskId) ?? 0;
    const tooOld = settings.maxAgeMs > 0 && now - entry.createdAt > settings.maxAgeMs;
    const overTask = count >= settings.maxPerTask;
    const overTotal = keep.length >= settings.maxTotal;
    if (tooOld || overTask || overTotal) {
      remove.push(entry);
    } else {
      keep.push(entry);
      perTask.set(entry.taskId, count + 1);
    }
  }
  return { keep, remove };
}

const CHECKPOINT_FILE = /^(.*)\.r(\d+)\.(\d+)\.json$/;

/** List checkpoint files in a directory, ignoring anything we did not write. */
export async function listCheckpoints(dir) {
  let names;
  try {
    names = await readdir(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const entries = [];
  for (const name of names) {
    const match = CHECKPOINT_FILE.exec(name);
    if (!match) continue;
    entries.push({
      path: join(dir, name),
      taskId: match[1],
      round: Number(match[2]),
      createdAt: Number(match[3]),
    });
  }
  return entries;
}

/**
 * Apply bounded retention to a checkpoint directory.
 * @returns {{kept: number, removed: number, removedPaths: string[]}}
 */
export async function applyRetention(dir, policy = DEFAULT_RETENTION, now = Date.now()) {
  const entries = await listCheckpoints(dir);
  const { keep, remove } = planRetention(entries, policy, now);
  for (const entry of remove) await unlink(entry.path);
  return { kept: keep.length, removed: remove.length, removedPaths: remove.map(entry => entry.path) };
}
