/**
 * Engine-side online state machine for the outbound-polling worker.
 *
 * Why polling: on this phone the DSH engine listens on 127.0.0.1 only, so an
 * inbound dispatch connection from DirectWork is impossible (R01-D,
 * docs/research/D-r01-android-runtime.md). The phone must poll and claim.
 *
 * This module owns only the decision logic: given a clock, a reachability
 * probe, capacity and the active task ids, it decides whether the worker is
 * online, when to poll next, and how long to back off after a failure. It never
 * performs I/O itself and never holds a credential.
 *
 * Heartbeat semantics: the heartbeat is a single latest-only slot (one row per
 * node in DirectWork's `worker_poll_pulse`, PRIMARY KEY node). This module
 * exposes exactly one payload and a revision counter - it must never be used to
 * append a row per tick.
 */

/** Poll policy. Cadences are aligned with DirectWork's pulse freshness windows. */
export const DEFAULT_POLL_POLICY = Object.freeze({
  /** While work is active. DirectWork writes the pulse at most once per 15 s. */
  activeMs: 15_000,
  /** No active work: poll more slowly to save battery. */
  idleMs: 30_000,
  /** First retry delay after a failure. */
  baseBackoffMs: 5_000,
  /** Upper bound for the exponential backoff. */
  maxBackoffMs: 300_000,
  /** +/- fraction applied to every backoff delay. */
  jitter: 0.2,
  /** Minimum interval between two heartbeat payloads. */
  heartbeatMinMs: 15_000,
  /** Hard cap on the number of task ids carried in one heartbeat. */
  maxActiveTaskIds: 8,
});

/** @returns {number} integer clamped into [lo, hi]; non-finite input becomes lo. */
export function clampInt(value, lo, hi) {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, n));
}

/**
 * Exponential backoff with symmetric jitter.
 * @param {number} failures 1-based consecutive failure count
 * @param {{baseBackoffMs:number,maxBackoffMs:number,jitter:number}} policy
 * @param {() => number} random uniform [0,1)
 */
export function backoffDelay(failures, policy = DEFAULT_POLL_POLICY, random = Math.random) {
  const n = Math.max(1, Math.trunc(failures));
  const exp = Math.min(policy.maxBackoffMs, policy.baseBackoffMs * 2 ** (n - 1));
  const spread = 1 + policy.jitter * (random() * 2 - 1);
  return clampInt(Math.round(exp * spread), 1, policy.maxBackoffMs);
}

/** Keep only a short, inert token. Anything URL-, token- or secret-looking is dropped. */
export function safeToken(value, maxLength = 64) {
  const s = String(value ?? '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(s)) return '';
  if (/token|secret|bearer|password|passwd|apikey|api_key/i.test(s)) return '';
  return s.slice(0, maxLength);
}

/** Bounded, sorted, de-duplicated list of task ids. */
export function sanitizeTaskIds(ids, max = DEFAULT_POLL_POLICY.maxActiveTaskIds) {
  if (!Array.isArray(ids)) return [];
  const out = [];
  for (const id of ids) {
    const token = safeToken(id, 64);
    if (token && !out.includes(token)) out.push(token);
    if (out.length >= max) break;
  }
  return out.sort();
}

async function resolveReachable(reachable) {
  if (typeof reachable === 'function') return Boolean(await reachable());
  if (reachable && typeof reachable.probe === 'function') return Boolean(await reachable.probe());
  return Boolean(reachable);
}

export class OnlineStateMachine {
  #clock;
  #random;
  #policy;
  #deviceId;
  #node;
  #engineVersion;
  #failures = 0;
  #online = false;
  #reason = 'init';
  #nextPollAt = 0;
  #backoffMs = 0;
  #lastHeartbeat = null;
  #heartbeatRevision = 0;
  #lastHeartbeatAt = -Infinity;

  /**
   * @param {{
   *   deviceId: string,
   *   node?: string,
   *   engineVersion?: string,
   *   clock?: () => number,
   *   random?: () => number,
   *   policy?: Partial<typeof DEFAULT_POLL_POLICY>,
   * }} options
   */
  constructor({ deviceId, node = '', engineVersion = '0.2.2-rc.1', clock = () => Date.now(), random = Math.random, policy = {} } = {}) {
    if (!safeToken(deviceId)) throw new TypeError('deviceId is required and must be an inert token');
    this.#deviceId = safeToken(deviceId);
    this.#node = safeToken(node, 8);
    this.#engineVersion = safeToken(engineVersion, 32);
    this.#clock = clock;
    this.#random = random;
    this.#policy = { ...DEFAULT_POLL_POLICY, ...policy };
    this.#nextPollAt = this.#clock();
  }

  get policy() {
    return this.#policy;
  }

  /** Latest heartbeat payload only (never an array). */
  get heartbeat() {
    return this.#lastHeartbeat;
  }

  get heartbeatRevision() {
    return this.#heartbeatRevision;
  }

  /** DirectWork node key this phone owns ('' when not configured). */
  get node() {
    return this.#node;
  }

  get snapshot() {
    return {
      online: this.#online,
      failures: this.#failures,
      backoffMs: this.#backoffMs,
      nextPollAt: this.#nextPollAt,
      reason: this.#reason,
      heartbeatRevision: this.#heartbeatRevision,
    };
  }

  /**
   * One poll decision.
   *
   * @param {{
   *   reachable?: boolean | (() => boolean | Promise<boolean>),
   *   activeTaskIds?: string[],
   *   capacity?: { total?: number, free?: number },
   *   userActive?: boolean,
   * }} input
   * @returns {Promise<{online:boolean,capacityFree:number,nextPollAt:number,backoffMs:number,reason:string}>}
   */
  async tick(input = {}) {
    const now = this.#clock();
    let reachable = false;
    try {
      reachable = await resolveReachable(input.reachable);
    } catch {
      reachable = false;
    }
    const activeTaskIds = sanitizeTaskIds(input.activeTaskIds, this.#policy.maxActiveTaskIds);
    const capacityFree = clampInt(input.capacity?.free ?? 0, 0, 4);

    if (reachable) {
      this.#failures = 0;
      this.#backoffMs = 0;
      this.#online = true;
      this.#reason = activeTaskIds.length > 0 ? 'active_poll' : input.userActive ? 'user_active_poll' : 'idle_poll';
      this.#nextPollAt = now + (activeTaskIds.length > 0 ? this.#policy.activeMs : this.#policy.idleMs);
    } else {
      this.#failures += 1;
      this.#online = false;
      this.#reason = 'network_unreachable';
      this.#backoffMs = backoffDelay(this.#failures, this.#policy, this.#random);
      this.#nextPollAt = now + this.#backoffMs;
    }

    return {
      online: this.#online,
      capacityFree,
      nextPollAt: this.#nextPollAt,
      backoffMs: this.#backoffMs,
      reason: this.#reason,
    };
  }

  /** True when the next poll is due at `now` (defaults to the injected clock). */
  shouldPoll(now = this.#clock()) {
    return now >= this.#nextPollAt;
  }

  /**
   * Build (and remember) the single latest heartbeat payload.
   * Returns null when the payload is unchanged and younger than `heartbeatMinMs`,
   * so a caller polling every second cannot spam the node.
   *
   * @param {{ capacity?: { total?: number, free?: number }, activeTaskIds?: string[] }} input
   * @returns {{deviceId:string,node:string,online:boolean,capacity:{total:number,free:number},activeTaskIds:string[],engineVersion:string}|null}
   */
  heartbeatFor(input = {}) {
    const now = this.#clock();
    const payload = {
      deviceId: this.#deviceId,
      node: this.#node,
      online: this.#online,
      capacity: {
        total: clampInt(input.capacity?.total ?? 0, 0, 4),
        free: clampInt(input.capacity?.free ?? 0, 0, 4),
      },
      activeTaskIds: sanitizeTaskIds(input.activeTaskIds, this.#policy.maxActiveTaskIds),
      engineVersion: this.#engineVersion,
    };
    const same = this.#lastHeartbeat !== null && JSON.stringify(payload) === JSON.stringify(this.#lastHeartbeat);
    if (same && now - this.#lastHeartbeatAt < this.#policy.heartbeatMinMs) return null;
    this.#lastHeartbeat = payload;
    this.#lastHeartbeatAt = now;
    this.#heartbeatRevision += 1;
    return payload;
  }
}
