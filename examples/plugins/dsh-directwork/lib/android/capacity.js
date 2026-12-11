/**
 * Capacity model for the Android worker.
 *
 * Numbers come from the real device measured in R01-D
 * (docs/research/D-r01-android-runtime.md):
 *   - one DSH engine process is ~1.13 GB RSS on this phone;
 *   - the phone has 11.1 GB RAM, of which 3.5-4.5 GB was available;
 *   - DirectWork's consumer hard-caps a node at 4 slots.
 *
 * The model deliberately promises less than the maximum: two work slots by
 * default, four at most, and one slot is given back to the user whenever a
 * user-facing conversation is active.
 */

/** Slots promised by default on this phone. */
export const DEFAULT_SLOTS = 2;
/** Hard ceiling, matching DirectWork's consumer hard cap. */
export const HARD_MAX_SLOTS = 4;
/** Measured RSS of the already-running engine (R01-D, /proc/9992/status). */
export const ENGINE_BASELINE_RSS_MB = 1130;
/** Conservative additional RSS for one busy work slot (session + tools). */
export const SLOT_RSS_MB = 700;
/** Memory kept free for Android, the Flutter UI and the user's own chat. */
export const MIN_HEADROOM_MB = 768;

function clampInt(value, lo, hi) {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, n));
}

/**
 * @param {{
 *   requestedSlots?: number,
 *   activeTasks?: number,
 *   userConversationActive?: boolean,
 *   memAvailableMb?: number,
 *   engineRssMb?: number,
 * }} input
 * @returns {{
 *   total:number, free:number, busy:number, requested:number,
 *   hardMax:number, userReserved:number, reasons:string[]
 * }}
 */
export function computeCapacity({
  requestedSlots = DEFAULT_SLOTS,
  activeTasks = 0,
  userConversationActive = false,
  memAvailableMb,
  engineRssMb = ENGINE_BASELINE_RSS_MB,
} = {}) {
  const requested = clampInt(requestedSlots, 0, HARD_MAX_SLOTS);
  const reasons = [];
  let total = Math.min(requested, HARD_MAX_SLOTS);

  if (userConversationActive && total > 0) {
    total -= 1;
    reasons.push('user_conversation_reserves_slot');
  }

  if (Number.isFinite(Number(memAvailableMb))) {
    const available = Number(memAvailableMb);
    // The engine is already resident; only the headroom above it can host slots.
    const usable = Math.max(0, available - MIN_HEADROOM_MB);
    const byMemory = Math.floor(usable / SLOT_RSS_MB);
    if (byMemory < total) {
      total = byMemory;
      reasons.push('memory_headroom_limits_slots');
    }
    if (available < MIN_HEADROOM_MB) reasons.push('memory_pressure');
  }

  const busy = clampInt(activeTasks, 0, HARD_MAX_SLOTS);
  const free = Math.max(0, total - busy);

  return {
    total,
    free,
    busy: Math.min(busy, total),
    requested,
    hardMax: HARD_MAX_SLOTS,
    userReserved: userConversationActive ? 1 : 0,
    reasons,
  };
}

/** Worst-case RSS if every slot were busy - for reporting, not for admission. */
export function estimateMemoryMb({ slots = DEFAULT_SLOTS, engineRssMb = ENGINE_BASELINE_RSS_MB } = {}) {
  return engineRssMb + clampInt(slots, 0, HARD_MAX_SLOTS) * SLOT_RSS_MB + MIN_HEADROOM_MB;
}
