/**
 * Restart / network-loss recovery for Android work tasks.
 *
 * Invariant (integration contract #2): a crash or restart never starts a second
 * parallel attempt for a non-terminal task. Recovery first reads durable state
 * (task record + checkpoint), decides, and only then lets the caller act.
 *
 * The checkpoint schema itself is owned by E (lib/longtask/checkpoint.js). This
 * module consumes a minimal shape and tolerates extra fields:
 *   { attempt:number, roundId?:string, phase?:string, lastHeartbeatAt?:number,
 *     terminal?:boolean, sessionId?:string }
 */

import { backoffDelay, DEFAULT_POLL_POLICY } from './online.js';

/** Task statuses that need no recovery. */
export const TERMINAL_STATUSES = Object.freeze(['succeeded', 'failed', 'cancelled', 'timed_out']);

/** How long after lease expiry we still refuse to reclaim without a fresh checkpoint. */
export const DEFAULT_STALE_MS = 15 * 60_000;

export function isTerminal(status) {
  return TERMINAL_STATUSES.includes(String(status));
}

/**
 * Decide what to do with one task at engine start.
 *
 * @param {{
 *   task: null | {
 *     taskId:string, dispatchId?:string, projectId?:string, attempt:number,
 *     status:string, lease?: {leaseId:string, owner:string, expiresAt:number} | null,
 *     startedAt?:number,
 *   },
 *   checkpoint?: { attempt:number, roundId?:string, phase?:string, lastHeartbeatAt?:number, terminal?:boolean, sessionId?:string } | null,
 *   deviceId: string,
 *   now: number,
 *   staleMs?: number,
 }} input
 * @returns {{
 *   action: 'idle'|'abandon'|'resume'|'reclaim'|'wait',
 *   taskId?:string, attempt?:number, leaseId?:string, reason:string,
 *   nextCheckAt?:number,
 * }}
 */
export function decideStartupRecovery({ task, checkpoint = null, deviceId, now, staleMs = DEFAULT_STALE_MS }) {
  if (!task) return { action: 'idle', reason: 'no_task' };

  const taskId = task.taskId;
  const attempt = Math.max(0, Math.trunc(Number(task.attempt) || 0));

  if (isTerminal(task.status)) {
    return { action: 'abandon', taskId, attempt, reason: `terminal:${task.status}` };
  }
  if (checkpoint?.terminal) {
    return { action: 'abandon', taskId, attempt, reason: 'checkpoint_terminal' };
  }
  // A checkpoint from a newer attempt means this task record is stale.
  if (checkpoint && Number(checkpoint.attempt) > attempt + 1) {
    return { action: 'abandon', taskId, attempt, reason: 'checkpoint_ahead_of_task' };
  }

  const lease = task.lease ?? null;
  if (lease && lease.owner === deviceId && Number(lease.expiresAt) > now) {
    return {
      action: 'resume',
      taskId,
      attempt,
      leaseId: lease.leaseId,
      reason: 'own_live_lease',
      nextCheckAt: Number(lease.expiresAt),
    };
  }
  if (lease && lease.owner !== deviceId && Number(lease.expiresAt) > now) {
    return { action: 'wait', taskId, attempt, reason: 'other_device_lease', nextCheckAt: Number(lease.expiresAt) };
  }

  // Lease expired (or absent). Reclaim only when the checkpoint is also stale:
  // otherwise the previous attempt may still be alive without a renewed lease.
  const lastBeat = Number(checkpoint?.lastHeartbeatAt ?? task.startedAt ?? 0);
  const deadAfter = Math.max(Number(lease?.expiresAt ?? 0), lastBeat) + staleMs;
  if (now < deadAfter) {
    return { action: 'wait', taskId, attempt, reason: 'attempt_may_still_be_alive', nextCheckAt: deadAfter };
  }
  return {
    action: 'reclaim',
    taskId,
    attempt: attempt + 1,
    reason: 'lease_and_checkpoint_stale',
  };
}

/**
 * In-process guard: only one attempt per task may be started in this engine.
 * Keep the returned token and pass it back to `endAttempt`.
 *
 * @param {Map<string, number>} attempts map taskId -> attempt
 * @param {string} taskId
 * @param {number} attempt
 * @returns {boolean} true when this call owns the attempt, false for a duplicate
 */
export function beginAttempt(attempts, taskId, attempt) {
  if (!(attempts instanceof Map)) throw new TypeError('attempts must be a Map');
  const current = attempts.get(taskId);
  if (current !== undefined) return false;
  attempts.set(taskId, Math.trunc(Number(attempt) || 0));
  return true;
}

export function endAttempt(attempts, taskId) {
  return attempts.delete(taskId);
}

/**
 * Network loss while a task is running: keep the task, retry the heartbeat
 * with the same jittered backoff as polling. The task is never released here.
 *
 * @param {{ failures:number, now:number, policy?:object, random?:() => number }} input
 * @returns {{ keepTask:true, backoffMs:number, nextHeartbeatAt:number, reason:string }}
 */
export function onNetworkLost({ failures, now, policy = DEFAULT_POLL_POLICY, random = Math.random }) {
  const backoffMs = backoffDelay(Math.max(1, failures), policy, random);
  return {
    keepTask: true,
    backoffMs,
    nextHeartbeatAt: now + backoffMs,
    reason: 'network_lost_keep_task',
  };
}

/**
 * Resume from the checkpoint after process death. Never invents a new attempt:
 * the checkpoint's attempt is reused, and the caller must re-open the recorded
 * session instead of starting a fresh one.
 *
 * @param {{ checkpoint: {attempt:number, roundId?:string, phase?:string, sessionId?:string} | null,
 *           task?: {taskId:string, attempt:number} | null }} input
 * @returns {{ action:'resume'|'restart'|'idle', taskId?:string, attempt?:number, roundId?:string,
 *            phase?:string, sessionId?:string, reason:string }}
 */
export function resumeFromCheckpoint({ checkpoint, task }) {
  if (!task) return { action: 'idle', reason: 'no_task' };
  if (!checkpoint) {
    return { action: 'restart', taskId: task.taskId, attempt: Math.max(0, Number(task.attempt) || 0), reason: 'no_checkpoint' };
  }
  const attempt = Math.max(0, Math.trunc(Number(checkpoint.attempt) || 0));
  return {
    action: 'resume',
    taskId: task.taskId,
    attempt,
    roundId: checkpoint.roundId,
    phase: checkpoint.phase,
    sessionId: checkpoint.sessionId,
    reason: 'checkpoint_present',
  };
}
