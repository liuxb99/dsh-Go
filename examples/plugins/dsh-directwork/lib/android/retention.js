/**
 * Local retention for Android worker state.
 *
 * - Work reports: a 5-slot ring per (agent, project). Adding a sixth report
 *   overwrites the oldest slot; nothing is ever appended unboundedly.
 * - Heartbeat: exactly one latest-only document per node (DirectWork keeps one
 *   `worker_poll_pulse` row per node; this mirrors it locally).
 *
 * This module only ever touches keys under the `android/` prefix of the local
 * durable store. It never issues a DELETE or DDL against production rows -
 * Supabase retention is DirectWork's business (DECISIONS.md D5).
 */

import { clampInt, safeToken, sanitizeTaskIds } from './online.js';

/** Number of retained work reports per (agent, project). */
export const REPORT_SLOTS = 5;

/** Local key prefix owned by this module. */
export const LOCAL_PREFIX = 'android/';

/** Single heartbeat document key. */
export const HEARTBEAT_KEY = 'android/heartbeat';

function assertLocalKey(key) {
  const s = String(key ?? '');
  if (!s.startsWith(LOCAL_PREFIX)) {
    throw new Error(`refusing to touch non-local key: ${s || '(empty)'}`);
  }
  if (/supabase|directwork|production/i.test(s)) {
    throw new Error(`refusing production-looking key: ${s}`);
  }
  return s;
}

function normaliseEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const seq = Math.trunc(Number(entry.seq));
  if (!Number.isFinite(seq)) return null;
  return {
    seq,
    reportId: String(entry.reportId ?? ''),
    at: Math.trunc(Number(entry.at) || 0),
    report: entry.report ?? null,
  };
}

function normaliseDoc(doc, slots) {
  const entries = Array.isArray(doc?.entries) ? doc.entries.map(normaliseEntry).filter(Boolean) : [];
  const seq = Math.max(
    Math.trunc(Number(doc?.seq) || 0),
    ...entries.map((e) => e.seq),
  );
  return { v: 1, slots, seq, entries };
}

/**
 * Bounded heartbeat payload: fixed field set, inert short strings, no secrets.
 * Unknown fields are dropped.
 */
export function boundHeartbeat(payload = {}) {
  return {
    deviceId: safeToken(payload.deviceId, 64),
    node: safeToken(payload.node, 8),
    online: Boolean(payload.online),
    capacity: {
      total: clampInt(payload.capacity?.total ?? 0, 0, 4),
      free: clampInt(payload.capacity?.free ?? 0, 0, 4),
    },
    activeTaskIds: sanitizeTaskIds(payload.activeTaskIds, 8),
    engineVersion: safeToken(payload.engineVersion, 32),
  };
}

export class ReportRing {
  #store;
  #now;
  #slots;

  /**
   * @param {{ store: { get(k:string):Promise<any>, set(k:string,v:any):Promise<any>,
   *                   update(k:string,fn:(v:any)=>any):Promise<any>, list?(p:string):Promise<string[]> },
   *           now?: () => number, slots?: number }} deps
   */
  constructor({ store, now = () => Date.now(), slots = REPORT_SLOTS }) {
    if (!store || typeof store.update !== 'function') throw new TypeError('store with update() is required');
    this.#store = store;
    this.#now = now;
    this.#slots = clampInt(slots, 1, REPORT_SLOTS);
  }

  static key(agentId, projectId) {
    const a = safeToken(agentId, 48);
    const p = safeToken(projectId, 48);
    if (!a || !p) throw new TypeError('agentId and projectId are required');
    return assertLocalKey(`android/reports/${a}/${p}`);
  }

  /** Newest first. */
  async list(agentId, projectId) {
    const doc = normaliseDoc(await this.#store.get(ReportRing.key(agentId, projectId)), this.#slots);
    return [...doc.entries].sort((x, y) => y.seq - x.seq);
  }

  /**
   * Add or replace one report. Same reportId is idempotent (no new sequence).
   * @returns {Promise<{seq:number, reportId:string, at:number, evicted:boolean}>}
   */
  async add({ agentId, projectId, reportId, report = null, at = this.#now() }) {
    const key = ReportRing.key(agentId, projectId);
    const id = String(reportId ?? '');
    if (!id) throw new TypeError('reportId is required');
    const result = await this.#store.update(key, (current) => {
      const doc = normaliseDoc(current, this.#slots);
      const existing = doc.entries.find((e) => e.reportId === id);
      if (existing) {
        existing.report = report;
        existing.at = at;
        return { ...doc, entries: doc.entries };
      }
      doc.seq += 1;
      let evicted = false;
      if (doc.entries.length < this.#slots) {
        doc.entries.push({ seq: doc.seq, reportId: id, at, report });
      } else {
        let oldest = 0;
        for (let i = 1; i < doc.entries.length; i += 1) {
          if (doc.entries[i].seq < doc.entries[oldest].seq) oldest = i;
        }
        doc.entries[oldest] = { seq: doc.seq, reportId: id, at, report };
        evicted = true;
      }
      return { ...doc, entries: doc.entries, lastEvicted: evicted };
    });
    return { seq: result.seq, reportId: id, at, evicted: Boolean(result.lastEvicted) };
  }

  /** Trim an existing document back to the configured slot count. Local only. */
  async prune(agentId, projectId) {
    const key = ReportRing.key(agentId, projectId);
    return this.#store.update(key, (current) => {
      const doc = normaliseDoc(current, this.#slots);
      const entries = [...doc.entries].sort((x, y) => y.seq - x.seq).slice(0, this.#slots);
      return { ...doc, entries };
    });
  }
}

export class HeartbeatSlot {
  #store;
  #key;

  /** @param {{ store: { get(k:string):Promise<any>, set(k:string,v:any):Promise<any> }, key?: string }} deps */
  constructor({ store, key = HEARTBEAT_KEY }) {
    if (!store || typeof store.set !== 'function') throw new TypeError('store with set() is required');
    this.#store = store;
    this.#key = assertLocalKey(key);
  }

  get key() {
    return this.#key;
  }

  /** Replace the single latest heartbeat. Never appends. */
  async set(payload) {
    const bounded = boundHeartbeat(payload);
    await this.#store.set(this.#key, bounded);
    return bounded;
  }

  async get() {
    const doc = await this.#store.get(this.#key);
    return doc ? boundHeartbeat(doc) : null;
  }
}
