/**
 * Per-phone node identity for the Android worker.
 *
 * Why an explicit identity file: inside the proot Ubuntu environment the
 * engine cannot read any Android identifier (`/system/build.prop` is
 * permission-denied, `getprop` needs the phone bridge, and `/etc/machine-id`
 * belongs to the shared rootfs image, not to the phone). DSH's own
 * `project_goal` device ids are process-scoped (`device-<pid>`), so they change
 * on every engine restart and must never be used as a node identity.
 *
 * Therefore one phone = one small JSON file, created once by the user/installer:
 *
 *   $DSH_HOME/dsh-go/node.json
 *   {
 *     "name": "s24",                  // short human name, unique per phone
 *     "node": "O87",                  // DirectWork node key (whitelisted)
 *     "deviceId": "s24-1f3c9a2b"       // stable, non-secret token
 *   }
 *
 * `node` is not free-form: DirectWork's SQL rejects anything outside
 * ODA/O87/UL7/MAC/DEBIAN, and each phone must own a distinct key (one
 * `worker_poll_pulse` row per node).
 */

import { safeToken } from './online.js';

/** Node keys accepted by DirectWork's Supabase functions (R01-D finding). */
export const DIRECTWORK_NODE_KEYS = Object.freeze(['ODA', 'O87', 'UL7', 'MAC', 'DEBIAN']);

/** File (relative to DSH_HOME) holding this phone's identity. */
export const IDENTITY_PATH = 'dsh-go/node.json';

/** Prefix of the opaque device id; never a secret, never derived from hardware. */
export const DEVICE_ID_PREFIX = 'device-';

/**
 * Validate one identity object. Fail closed: an unknown DirectWork node key is
 * an error, never silently replaced, because a wrong key writes another
 * phone's heartbeat row.
 *
 * @param {unknown} value
 * @returns {{name:string,node:string,deviceId:string}}
 */
export function validateNodeIdentity(value) {
  if (!value || typeof value !== 'object') throw new TypeError('node identity must be an object');
  const name = safeToken(value.name, 32);
  if (!name) throw new TypeError('node identity: "name" must be a short inert token (e.g. s24)');
  const node = String(value.node ?? '').toUpperCase();
  if (!DIRECTWORK_NODE_KEYS.includes(node)) {
    throw new TypeError(
      `node identity: "node" must be one of ${DIRECTWORK_NODE_KEYS.join(', ')} (DirectWork whitelist), got ${JSON.stringify(value.node)}`,
    );
  }
  const deviceId = safeToken(value.deviceId, 64);
  if (!deviceId || !deviceId.startsWith(DEVICE_ID_PREFIX)) {
    throw new TypeError(`node identity: "deviceId" must start with ${DEVICE_ID_PREFIX}`);
  }
  return { name, node, deviceId };
}

/** Human-readable summary for logs/UI - no secrets involved. */
export function describeNodeIdentity(identity) {
  const { name, node, deviceId } = validateNodeIdentity(identity);
  return `${name} (DirectWork node ${node}, ${deviceId})`;
}

/**
 * Load this phone's identity from `$DSH_HOME/dsh-go/node.json`, with optional
 * environment overrides (useful for tests and for a temporary second identity
 * on the same phone; both are inert tokens):
 *   DSH_NODE_NAME, DSH_DIRECTWORK_NODE_KEY, DSH_NODE_DEVICE_ID
 *
 * Returns `null` when no identity is configured - the caller decides whether
 * that is fatal (the first phase only runs while DSH Go is online, so an
 * unconfigured node simply does not register).
 *
 * @param {{home:string, env?:Record<string,string|undefined>, readFile?:(p:string)=>string}} input
 * @returns {{name:string,node:string,deviceId:string,source:string}|null}
 */
export function loadNodeIdentity({ home, env = {}, readFile }) {
  if (!home) throw new TypeError('home is required');
  if (typeof readFile !== 'function') throw new TypeError('readFile is required');
  const path = `${String(home).replace(/\/$/, '')}/${IDENTITY_PATH}`;
  let fileValue = {};
  let text = null;
  try {
    text = readFile(path);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (text !== null) {
    try {
      fileValue = JSON.parse(text);
    } catch {
      throw new TypeError(`node identity file is not valid JSON: ${path}`);
    }
  }
  const merged = {
    name: env.DSH_NODE_NAME ?? fileValue.name,
    node: env.DSH_DIRECTWORK_NODE_KEY ?? fileValue.node,
    deviceId: env.DSH_NODE_DEVICE_ID ?? fileValue.deviceId,
  };
  if (merged.name === undefined && merged.node === undefined && merged.deviceId === undefined) return null;
  const source = text !== null ? path : 'env';
  return { ...validateNodeIdentity(merged), source };
}

/**
 * Build a fresh identity for one phone. `name` is the user-visible short name
 * (`s24`, `s24u`, ...); the node key must be assigned explicitly from the
 * DirectWork whitelist so two phones can never share a heartbeat row.
 *
 * @param {{name:string, node:string, random?:()=>number}} input
 * @returns {{name:string,node:string,deviceId:string}}
 */
export function createNodeIdentity({ name, node, random = Math.random }) {
  const suffix = Array.from({ length: 8 }, () => Math.floor(random() * 16).toString(16)).join('');
  return validateNodeIdentity({ name, node, deviceId: `${DEVICE_ID_PREFIX}${suffix}` });
}

/**
 * Serialize an identity for `node.json`. Fixed field order, no extra fields.
 * @param {unknown} identity
 */
export function serializeNodeIdentity(identity) {
  const { name, node, deviceId } = validateNodeIdentity(identity);
  return `${JSON.stringify({ name, node, deviceId }, null, 2)}\n`;
}
