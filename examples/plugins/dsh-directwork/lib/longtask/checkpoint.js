// Versioned durable checkpoint for one long-running project round.
//
// A checkpoint is the machine-readable handoff between attempts:
//
//   {
//     version, projectId, roundId, attempt,
//     goal, plan[], completed[], next[], blockers[],
//     git: { branch, head }, sessionId,
//     context: { used, limit, reason },
//     lastError: null | { code, message, retryable? },
//     createdAt, updatedAt
//   }
//
// The module owns four things:
//   1. Schema validation (strict: unknown fields are corruption).
//   2. Migration from older shapes (v0 unversioned, v1 task/round) to the
//      current version; an unknown future version is rejected, never guessed.
//   3. Monotonic replay: `advanceCheckpoint` never loses completed work and is
//      idempotent, so replay after a crash yields the same state.
//   4. Persistence: an atomic file write (tmp + fsync + rename + directory
//      fsync) and bounded history in a key-value Store (newest N per project).
//
// Checkpoints are plain data; they never contain credentials or model output
// beyond bounded strings.

import { open, readFile, rename, unlink, mkdir } from 'node:fs/promises';
import { dirname, join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';

/** Current on-disk/versioned shape. */
export const CURRENT_CHECKPOINT_VERSION = 2;

/** Key prefix used by checkpoint history in a Store. */
export const CHECKPOINT_PREFIX = 'checkpoint:';

/** Keep the newest N checkpoints per project by default. */
export const DEFAULT_HISTORY_LIMIT = 10;

const MAX_TEXT = 4000;
const MAX_ITEM = 2000;
const MAX_LIST = 200;
const MAX_BLOCKERS = 50;

/** Structured checkpoint failure with a stable code. */
export class CheckpointError extends Error {
  constructor(message, code = 'CHECKPOINT_INVALID', details = []) {
    super(message);
    this.name = 'CheckpointError';
    this.code = code;
    this.details = details;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function push(errors, condition, message) {
  if (!condition) errors.push(message);
}

function checkText(errors, value, field, { allowEmpty = false, nullable = false } = {}) {
  if (nullable && value === null) return;
  if (typeof value !== 'string') {
    errors.push(`${field} must be a string${nullable ? ' or null' : ''}`);
    return;
  }
  if (!allowEmpty && value.trim().length === 0) errors.push(`${field} must not be empty`);
  if (value.length > MAX_TEXT) errors.push(`${field} exceeds ${MAX_TEXT} characters`);
}

function checkStringList(errors, value, field, { maxItems = MAX_LIST } = {}) {
  if (!Array.isArray(value)) {
    errors.push(`${field} must be an array of strings`);
    return;
  }
  if (value.length > maxItems) errors.push(`${field} has more than ${maxItems} entries`);
  value.forEach((item, index) => {
    if (typeof item !== 'string') errors.push(`${field}[${index}] must be a string`);
    else if (item.length > MAX_ITEM) errors.push(`${field}[${index}] exceeds ${MAX_ITEM} characters`);
  });
}

function checkBlocker(errors, blocker, index) {
  const field = `blockers[${index}]`;
  if (!isPlainObject(blocker)) {
    errors.push(`${field} must be an object`);
    return;
  }
  const allowed = new Set(['code', 'message', 'count', 'firstSeenAt', 'lastSeenAt']);
  for (const key of Object.keys(blocker)) if (!allowed.has(key)) errors.push(`unknown field: ${field}.${key}`);
  checkText(errors, blocker.code, `${field}.code`);
  if (typeof blocker.code === 'string' && blocker.code.length > 200) errors.push(`${field}.code is too long`);
  checkText(errors, blocker.message, `${field}.message`, { allowEmpty: true });
  if (blocker.count !== undefined && (!Number.isSafeInteger(blocker.count) || blocker.count < 1)) {
    errors.push(`${field}.count must be a positive integer when present`);
  }
  for (const key of ['firstSeenAt', 'lastSeenAt']) {
    if (blocker[key] !== undefined && !isNonNegativeNumber(blocker[key])) {
      errors.push(`${field}.${key} must be a non-negative epoch millisecond number`);
    }
  }
}

const CURRENT_FIELDS = new Set([
  'version', 'projectId', 'roundId', 'attempt', 'goal', 'plan', 'completed',
  'next', 'blockers', 'git', 'sessionId', 'context', 'lastError', 'createdAt', 'updatedAt',
]);

/**
 * Validate a current-version checkpoint.
 * @returns {{ ok: boolean, errors: string[], value: object|null }}
 */
export function validateCheckpoint(record) {
  const errors = [];
  if (!isPlainObject(record)) {
    return { ok: false, errors: ['checkpoint must be an object'], value: null };
  }
  for (const key of Object.keys(record)) {
    if (!CURRENT_FIELDS.has(key)) errors.push(`unknown field: ${key}`);
  }
  if (record.version !== CURRENT_CHECKPOINT_VERSION) {
    errors.push(`version must be ${CURRENT_CHECKPOINT_VERSION}`);
  }
  checkText(errors, record.projectId, 'projectId');
  checkText(errors, record.roundId, 'roundId');
  push(errors, Number.isSafeInteger(record.attempt) && record.attempt >= 1, 'attempt must be a positive integer');
  checkText(errors, record.goal, 'goal');
  checkStringList(errors, record.plan, 'plan');
  checkStringList(errors, record.completed, 'completed');
  checkStringList(errors, record.next, 'next');

  if (!Array.isArray(record.blockers)) {
    errors.push('blockers must be an array');
  } else {
    if (record.blockers.length > MAX_BLOCKERS) errors.push(`blockers has more than ${MAX_BLOCKERS} entries`);
    record.blockers.forEach((blocker, index) => checkBlocker(errors, blocker, index));
  }

  if (!isPlainObject(record.git)) {
    errors.push('git must be an object');
  } else {
    for (const key of Object.keys(record.git)) {
      if (key !== 'branch' && key !== 'head') errors.push(`unknown field: git.${key}`);
    }
    push(errors, typeof record.git.branch === 'string', 'git.branch must be a string');
    push(errors, typeof record.git.head === 'string', 'git.head must be a string');
    if (typeof record.git.branch === 'string' && record.git.branch.length > 500) errors.push('git.branch is too long');
    if (typeof record.git.head === 'string' && record.git.head.length > 200) errors.push('git.head is too long');
  }

  checkText(errors, record.sessionId, 'sessionId', { nullable: true });

  if (!isPlainObject(record.context)) {
    errors.push('context must be an object');
  } else {
    for (const key of Object.keys(record.context)) {
      if (!['used', 'limit', 'reason'].includes(key)) errors.push(`unknown field: context.${key}`);
    }
    push(errors, isNonNegativeNumber(record.context.used), 'context.used must be a non-negative number');
    push(errors, isNonNegativeNumber(record.context.limit) && record.context.limit > 0, 'context.limit must be a positive number');
    checkText(errors, record.context.reason, 'context.reason', { allowEmpty: true });
  }

  if (record.lastError !== null) {
    if (!isPlainObject(record.lastError)) {
      errors.push('lastError must be null or an object');
    } else {
      for (const key of Object.keys(record.lastError)) {
        if (!['code', 'message', 'retryable'].includes(key)) errors.push(`unknown field: lastError.${key}`);
      }
      checkText(errors, record.lastError.code, 'lastError.code');
      checkText(errors, record.lastError.message, 'lastError.message', { allowEmpty: true });
      if (record.lastError.retryable !== undefined && typeof record.lastError.retryable !== 'boolean') {
        errors.push('lastError.retryable must be a boolean when present');
      }
    }
  }

  push(errors, isNonNegativeInteger(record.createdAt), 'createdAt must be a non-negative integer epoch millisecond value');
  push(errors, isNonNegativeInteger(record.updatedAt), 'updatedAt must be a non-negative integer epoch millisecond value');
  if (isNonNegativeInteger(record.createdAt) && isNonNegativeInteger(record.updatedAt)
    && record.updatedAt < record.createdAt) {
    errors.push('updatedAt must not be earlier than createdAt');
  }

  return { ok: errors.length === 0, errors, value: errors.length === 0 ? record : null };
}

/** Validate and throw one CheckpointError listing every problem. */
export function assertCheckpoint(record) {
  const result = validateCheckpoint(record);
  if (!result.ok) {
    throw new CheckpointError(`invalid checkpoint: ${result.errors.join('; ')}`, 'CHECKPOINT_INVALID', result.errors);
  }
  return record;
}

// ---------------------------------------------------------------------------
// Migration
// ---------------------------------------------------------------------------

function v0ToV1(raw) {
  return {
    ...raw,
    version: 1,
    taskId: raw.taskId ?? raw.projectId,
    round: raw.round ?? 1,
    plan: raw.plan ?? [],
    completed: raw.completed ?? [],
    next: raw.next ?? null,
    git: raw.git ?? { branch: '', head: '' },
    sessionId: raw.sessionId ?? null,
    lastError: raw.lastError ?? null,
    context: raw.context ?? { used: 0, limit: 1, reason: '' },
    createdAt: raw.createdAt ?? 0,
  };
}

function v1ToV2(raw) {
  const next = raw.next === null || raw.next === undefined
    ? []
    : Array.isArray(raw.next) ? raw.next : [raw.next];
  return {
    version: 2,
    projectId: raw.projectId ?? raw.taskId,
    roundId: raw.roundId ?? String(raw.round ?? 1),
    attempt: raw.attempt ?? 1,
    goal: raw.goal,
    plan: raw.plan ?? [],
    completed: raw.completed ?? [],
    next,
    blockers: raw.blockers ?? [],
    git: raw.git ?? { branch: '', head: '' },
    sessionId: raw.sessionId ?? null,
    context: raw.context ?? { used: 0, limit: 1, reason: '' },
    lastError: raw.lastError ?? null,
    createdAt: raw.createdAt ?? 0,
    updatedAt: raw.updatedAt ?? raw.createdAt ?? 0,
  };
}

const MIGRATIONS = new Map([
  [0, v0ToV1],
  [1, v1ToV2],
]);

/**
 * Bring an unknown/older checkpoint to the current version.
 * Unknown future versions are rejected with CHECKPOINT_VERSION_UNSUPPORTED.
 */
export function migrateCheckpoint(raw) {
  if (!isPlainObject(raw)) throw new CheckpointError('checkpoint must be an object', 'CHECKPOINT_INVALID');
  let version = raw.version === undefined ? 0 : raw.version;
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new CheckpointError(`checkpoint version "${String(raw.version)}" is not a non-negative integer`, 'CHECKPOINT_INVALID');
  }
  if (version > CURRENT_CHECKPOINT_VERSION) {
    throw new CheckpointError(
      `checkpoint version ${version} is newer than supported version ${CURRENT_CHECKPOINT_VERSION}`,
      'CHECKPOINT_VERSION_UNSUPPORTED',
    );
  }
  let record = raw;
  while (version < CURRENT_CHECKPOINT_VERSION) {
    const migration = MIGRATIONS.get(version);
    if (migration === undefined) {
      throw new CheckpointError(`no migration from checkpoint version ${version}`, 'CHECKPOINT_VERSION_UNSUPPORTED');
    }
    record = migration(record);
    version += 1;
    record = { ...record, version };
  }
  const result = validateCheckpoint(record);
  if (!result.ok) {
    throw new CheckpointError(`invalid checkpoint after migration: ${result.errors.join('; ')}`, 'CHECKPOINT_INVALID', result.errors);
  }
  return result.value;
}

// ---------------------------------------------------------------------------
// Canonical serialization and monotonic replay
// ---------------------------------------------------------------------------

function canonicalBlocker(blocker) {
  return {
    code: blocker.code,
    message: blocker.message,
    ...(blocker.count === undefined ? {} : { count: blocker.count }),
    ...(blocker.firstSeenAt === undefined ? {} : { firstSeenAt: blocker.firstSeenAt }),
    ...(blocker.lastSeenAt === undefined ? {} : { lastSeenAt: blocker.lastSeenAt }),
  };
}

/** Canonical field order: identical records always produce identical bytes. */
export function serializeCheckpoint(record) {
  assertCheckpoint(record);
  const ordered = {
    version: record.version,
    projectId: record.projectId,
    roundId: record.roundId,
    attempt: record.attempt,
    goal: record.goal,
    plan: record.plan,
    completed: record.completed,
    next: record.next,
    blockers: record.blockers.map(canonicalBlocker),
    git: { branch: record.git.branch, head: record.git.head },
    sessionId: record.sessionId,
    context: { used: record.context.used, limit: record.context.limit, reason: record.context.reason },
    lastError: record.lastError === null ? null : {
      code: record.lastError.code,
      message: record.lastError.message,
      ...(record.lastError.retryable === undefined ? {} : { retryable: record.lastError.retryable }),
    },
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
  return `${JSON.stringify(ordered)}\n`;
}

/** Parse and validate serialized checkpoint text. */
export function deserializeCheckpoint(text) {
  if (typeof text !== 'string') throw new CheckpointError('checkpoint text must be a string', 'CHECKPOINT_INVALID');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new CheckpointError(`invalid checkpoint JSON: ${error.message}`, 'CHECKPOINT_INVALID');
  }
  return migrateCheckpoint(parsed);
}

function mergeBlockers(previous, incoming) {
  const merged = new Map();
  for (const blocker of previous) {
    merged.set(`${blocker.code}\u0000${blocker.message}`, { ...blocker });
  }
  for (const blocker of incoming) {
    const key = `${blocker.code}\u0000${blocker.message}`;
    const old = merged.get(key);
    if (old === undefined) {
      merged.set(key, { ...blocker });
      continue;
    }
    merged.set(key, {
      code: blocker.code,
      message: blocker.message,
      count: Math.max(old.count ?? 1, blocker.count ?? 1),
      firstSeenAt: Math.min(old.firstSeenAt ?? Infinity, blocker.firstSeenAt ?? Infinity),
      lastSeenAt: Math.max(old.lastSeenAt ?? 0, blocker.lastSeenAt ?? 0),
    });
  }
  return [...merged.values()].sort((a, b) => a.code.localeCompare(b.code) || a.message.localeCompare(b.message));
}

/**
 * Monotonic merge of a checkpoint with a later patch.
 * - attempt and updatedAt never decrease
 * - completed is a set union, original order kept
 * - blockers merge by (code, message), keeping the largest count
 * - createdAt is preserved so replay is stable
 */
export function advanceCheckpoint(record, patch = {}) {
  const base = migrateCheckpoint(record);
  if (!isPlainObject(patch)) throw new CheckpointError('checkpoint patch must be an object', 'CHECKPOINT_INVALID');
  if (patch.projectId !== undefined && patch.projectId !== base.projectId) {
    throw new CheckpointError('checkpoint patch must not change projectId', 'CHECKPOINT_INVALID');
  }
  if (patch.roundId !== undefined && patch.roundId !== base.roundId) {
    throw new CheckpointError('checkpoint patch must not change roundId', 'CHECKPOINT_INVALID');
  }
  const completed = [...base.completed];
  const seen = new Set(completed);
  for (const item of patch.completed ?? []) {
    if (!seen.has(item)) {
      seen.add(item);
      completed.push(item);
    }
  }
  const merged = {
    ...base,
    attempt: Math.max(base.attempt, patch.attempt ?? base.attempt),
    goal: patch.goal ?? base.goal,
    plan: patch.plan ?? base.plan,
    completed,
    next: patch.next ?? base.next,
    blockers: patch.blockers === undefined ? base.blockers : mergeBlockers(base.blockers, patch.blockers),
    git: patch.git === undefined ? base.git : { branch: patch.git.branch, head: patch.git.head },
    sessionId: patch.sessionId === undefined ? base.sessionId : patch.sessionId,
    context: patch.context === undefined ? base.context : { ...base.context, ...patch.context },
    lastError: patch.lastError === undefined ? base.lastError : patch.lastError,
    updatedAt: Math.max(base.updatedAt, patch.updatedAt ?? base.updatedAt),
  };
  return assertCheckpoint(merged);
}

/** Fold a history (oldest first) into its final state. Idempotent. */
export function replayCheckpoints(records) {
  if (!Array.isArray(records)) throw new CheckpointError('checkpoint history must be an array', 'CHECKPOINT_INVALID');
  if (records.length === 0) return null;
  let state = migrateCheckpoint(records[0]);
  for (let index = 1; index < records.length; index += 1) {
    state = advanceCheckpoint(state, migrateCheckpoint(records[index]));
  }
  return state;
}

// ---------------------------------------------------------------------------
// Bounded history in a Store
// ---------------------------------------------------------------------------

/** Stable, sortable key for one checkpoint revision. */
export function checkpointKey(record, prefix = CHECKPOINT_PREFIX) {
  const current = migrateCheckpoint(record);
  return `${prefix}${encodeURIComponent(current.projectId)}:${encodeURIComponent(current.roundId)}:${String(current.attempt).padStart(6, '0')}:${String(current.updatedAt).padStart(16, '0')}`;
}

function compareNewestFirst(a, b) {
  return (b.updatedAt - a.updatedAt) || (b.attempt - a.attempt) || a.key.localeCompare(b.key);
}

/**
 * Persist one checkpoint and keep only the newest `historyLimit` per project.
 * @param {{ set: Function, list: Function, delete: Function }} store
 */
export async function saveCheckpoint(store, record, options = {}) {
  const current = migrateCheckpoint(record);
  const prefix = options.prefix ?? CHECKPOINT_PREFIX;
  const historyLimit = options.historyLimit ?? DEFAULT_HISTORY_LIMIT;
  if (!Number.isSafeInteger(historyLimit) || historyLimit < 1) {
    throw new TypeError('historyLimit must be a positive integer');
  }
  const key = checkpointKey(current, prefix);
  await store.set(key, current);
  const entries = (await store.list(`${prefix}${encodeURIComponent(current.projectId)}:`))
    .map((entry) => ({ key: entry.key, ...migrateCheckpoint(entry.value) }));
  entries.sort(compareNewestFirst);
  for (const entry of entries.slice(historyLimit)) await store.delete(entry.key);
  return { key, checkpoint: current };
}

/**
 * Load the newest valid checkpoint for a project.
 * Corrupt entries are skipped when an older valid one exists; if every entry is
 * corrupt an aggregate CheckpointError is thrown so the caller can repair or
 * discard explicitly instead of silently starting from nothing.
 */
export async function loadCheckpoint(store, projectId, options = {}) {
  const prefix = options.prefix ?? CHECKPOINT_PREFIX;
  const entries = (await store.list(`${prefix}${encodeURIComponent(projectId)}:`))
    .sort((a, b) => {
      const aTime = Number.isFinite(a.value?.updatedAt) ? a.value.updatedAt : -1;
      const bTime = Number.isFinite(b.value?.updatedAt) ? b.value.updatedAt : -1;
      return bTime - aTime || a.key.localeCompare(b.key);
    });
  if (entries.length === 0) return null;
  const problems = [];
  for (const entry of entries) {
    try {
      return migrateCheckpoint(entry.value);
    } catch (error) {
      problems.push(`${entry.key}: ${error.message}`);
    }
  }
  throw new CheckpointError(`no valid checkpoint for project "${projectId}": ${problems.join(' | ')}`, 'CHECKPOINT_CORRUPT', problems);
}

/** Every checkpoint for a project, oldest first, plus unreadable entries. */
export async function loadCheckpointHistory(store, projectId, options = {}) {
  const prefix = options.prefix ?? CHECKPOINT_PREFIX;
  const entries = await store.list(`${prefix}${encodeURIComponent(projectId)}:`);
  const records = [];
  const corrupt = [];
  for (const entry of entries) {
    try {
      records.push(migrateCheckpoint(entry.value));
    } catch (error) {
      corrupt.push({ key: entry.key, error: error.message });
    }
  }
  records.sort((a, b) => a.updatedAt - b.updatedAt || a.attempt - b.attempt);
  return { records, corrupt };
}

// ---------------------------------------------------------------------------
// Atomic file persistence (one document per file)
// ---------------------------------------------------------------------------

async function fsyncDirectory(dir) {
  let handle;
  try {
    handle = await open(dir, 'r');
    await handle.sync();
  } catch (error) {
    // Not every filesystem supports directory fsync; the rename is still atomic.
    if (!['EINVAL', 'EPERM', 'EISDIR', 'ENOTSUP', 'EBADF', 'ENOENT'].includes(error.code)) throw error;
  } finally {
    await handle?.close();
  }
}

/**
 * Write one checkpoint atomically: temp file in the same directory, fsync,
 * rename over the target, then fsync the directory. A crash leaves either the
 * old complete document or the new complete document, never a half-written one.
 */
export async function writeCheckpointAtomic(filePath, record) {
  const current = migrateCheckpoint(record);
  const text = serializeCheckpoint(current);
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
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

/** Read one checkpoint file. A missing file returns null. */
export async function readCheckpointFile(filePath) {
  let text;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  return deserializeCheckpoint(text);
}

// ---------------------------------------------------------------------------
// Next-step decision
// ---------------------------------------------------------------------------

/** Stable decision values shared with the round driver and the report. */
export const NEXT_ACTIONS = Object.freeze(['continue', 'done', 'blocked', 'retry']);

export const DEFAULT_NEXT_POLICY = Object.freeze({ maxRetries: 3 });

/** First remaining task of a round, or null when the plan is finished. */
export function selectNextTask(round) {
  const current = migrateCheckpoint(round);
  return current.next.length > 0 ? current.next[0] : null;
}

function normalizeAcceptance(acceptance) {
  if (acceptance === undefined || acceptance === null) return {};
  if (typeof acceptance !== 'object' || Array.isArray(acceptance)) {
    throw new TypeError('acceptance must be an object');
  }
  return acceptance;
}

function failedCriteria(acceptance) {
  const failed = [];
  for (const criterion of acceptance.criteria ?? []) {
    if (criterion !== null && typeof criterion === 'object' && criterion.status === 'failed') {
      failed.push(criterion);
    }
  }
  for (const item of acceptance.failed ?? []) {
    failed.push(typeof item === 'string' ? { criterion: item } : item);
  }
  return failed;
}

function isBlocked(acceptance) {
  if (acceptance.blocked === true) return true;
  if (Array.isArray(acceptance.blocked) && acceptance.blocked.length > 0) return true;
  if (typeof acceptance.blocked === 'string' && acceptance.blocked.length > 0) return true;
  return false;
}

/**
 * Decide what a finished round does next. `round` is a checkpoint record
 * (or anything migrateCheckpoint accepts); `acceptance` is the round result:
 *
 *   {
 *     passed?: boolean,
 *     criteria?: [{ criterion, status: 'passed'|'failed', retryable? }],
 *     failed?: [{ criterion, retryable? }] | string[],
 *     blocked?: boolean | string | string[],
 *     error?: { code, message, retryable? },
 *     retries?: number,
 *     maxRetries?: number,
 *     nextTask?: string
 *   }
 *
 * Returns exactly one of NEXT_ACTIONS. `explainNext` returns the same decision
 * with the reason and the task it would continue with.
 */
export function explainNext(round, acceptance = {}, policy = {}) {
  const settings = { ...DEFAULT_NEXT_POLICY, ...policy };
  const result = normalizeAcceptance(acceptance);
  let checkpoint;
  try {
    checkpoint = migrateCheckpoint(round);
  } catch (error) {
    return { action: 'blocked', reason: `invalid-checkpoint: ${error.message}`, nextTask: null };
  }
  const maxRetries = Number.isSafeInteger(result.maxRetries) && result.maxRetries >= 0
    ? result.maxRetries
    : settings.maxRetries;
  const retries = Number.isSafeInteger(result.retries) && result.retries >= 0 ? result.retries : 0;
  const nextTask = result.nextTask ?? selectNextTask(checkpoint);

  if (isBlocked(result)) {
    return { action: 'blocked', reason: 'acceptance-blocked', nextTask };
  }
  if (result.error !== undefined && result.error !== null && result.error.retryable === false) {
    return { action: 'blocked', reason: `permanent-error: ${result.error.code ?? 'unknown'}`, nextTask };
  }
  const failed = failedCriteria(result);
  if (failed.length > 0) {
    const retryable = result.error?.retryable === true
      || failed.some((item) => item.retryable === true);
    if (retryable && retries < maxRetries) {
      return { action: 'retry', reason: `retryable-failure (${retries}/${maxRetries})`, nextTask };
    }
    return {
      action: 'blocked',
      reason: retryable ? `retries-exhausted (${retries}/${maxRetries})` : 'non-retryable-failure',
      nextTask,
    };
  }
  if (result.passed === false) {
    if (retries < maxRetries) return { action: 'retry', reason: `not-passed (${retries}/${maxRetries})`, nextTask };
    return { action: 'blocked', reason: `retries-exhausted (${retries}/${maxRetries})`, nextTask };
  }
  if (nextTask !== null && nextTask !== undefined) {
    return { action: 'continue', reason: 'next-task-pending', nextTask };
  }
  return { action: 'done', reason: 'no-next-task', nextTask: null };
}

/** Contract-shaped decision: returns only the action string. */
export function decideNext(round, acceptance = {}, policy = {}) {
  return explainNext(round, acceptance, policy).action;
}

// ---------------------------------------------------------------------------
// Persist before releasing the lease (invariant 3)
// ---------------------------------------------------------------------------

/**
 * Persist the round checkpoint and only then release its lease.
 *
 * The lease is renewed first when it is about to expire, so a slow write can
 * never lose the round to another claimant. If persistence throws, the lease is
 * deliberately NOT released: the next owner must see the uncommitted round via
 * lease expiry, never a released lease with stale state.
 *
 * @param {{ set: Function, list: Function, delete: Function }} store
 * @param {object} record checkpoint to persist
 * @param {{ expiresAt?: number, renew?: Function, release?: Function }} [lease]
 * @param {{ now?: number, renewBeforeMs?: number, prefix?: string, historyLimit?: number }} [options]
 */
export async function persistThenRelease(store, record, lease = null, options = {}) {
  const now = options.now ?? Date.now();
  const renewBeforeMs = options.renewBeforeMs ?? 30_000;
  if (lease !== null && lease !== undefined
    && typeof lease.renew === 'function'
    && Number.isFinite(lease.expiresAt)
    && lease.expiresAt - now <= renewBeforeMs) {
    await lease.renew();
  }
  const saved = await saveCheckpoint(store, record, options);
  if (lease !== null && lease !== undefined && typeof lease.release === 'function') {
    await lease.release();
  }
  return saved;
}
