# Integration contract (draft v1, Lead-owned)

This file is the interface contract between the six agents. It is owned by the
Lead; agents propose changes through their round reports. Paths are relative to
the plugin package root.

## Package layout and ownership

| Path | Owner | Purpose |
|---|---|---|
| `lib/index.js` | F builds the skeleton; Lead owns final wiring | Cordis wiring, service registration, dshGo surface registration |
| `lib/native/session.js` | A | Create/resume/drive a DSH Agent+Session; model selection |
| `lib/native/team.js` | A | Start Agent Teams roster + task DAG in a session |
| `lib/directwork/client.js` | B | DirectWork HTTP/Supabase client: register, claim, heartbeat, progress, complete/fail |
| `lib/directwork/protocol.js` | B | Payload schemas, idempotency keys, state mapping, error policy |
| `lib/dispatch/orchestrator.js` | C | dispatch -> claim -> session -> team -> run -> report |
| `lib/dispatch/queue.js` | C | In-process claim loop, dedup by dispatch id, concurrency slots |
| `lib/android/online.js` | D | Online state, capacity, heartbeat content, reconnect/backoff |
| `lib/android/recovery.js` | D | Process/app restart recovery, lease re-claim rules |
| `lib/longtask/checkpoint.js` | E | Durable round state, handoff, acceptance stop, retry policy |
| `lib/longtask/continuation.js` | E | Auto-continue into a new session when context is exhausted |
| `lib/store.js` | E | storageDomain adapter (single writer per key) |
| `lib/ui.js` | F | dshGo panel/strip/actions, user-visible status |
| `package.json`, `cordis.patch.yml` | F | Manifest, versioning, release metadata |
| `test/**` | F + each owner | Unit tests; E2E harness in `test/e2e/` |
| `docs/research/**` | each agent | Round reports, never edited by another agent |

No agent edits another owner's files. Shared changes go through the Lead.

## Core interfaces (stable names)

```js
// lib/native/session.js
export async function openWorkSession({ cwd, preset, model, seed, resumeSessionId })
  // -> { sessionId, agent, dispose }
export async function driveToIdle(agent, { signal, timeoutMs }) // -> { status, lastMessage }

// lib/native/team.js
export async function startTeam({ leadAgent, roles, tasks }) // -> { teamId, taskIds }

// lib/directwork/client.js
export class DirectWorkClient {
  constructor({ baseUrl, token, deviceId, capacity })
  async register()
  async claim({ projectId, agentId, leaseMs }) // -> { taskId, dispatchId, payload, leaseId } | null
  async renew({ taskId, leaseId, leaseMs })
  async progress({ taskId, leaseId, phase, detail })
  async complete({ taskId, leaseId, result })
  async fail({ taskId, leaseId, error, retryable })
  async heartbeat({ online, capacity, activeTasks })
}

// lib/store.js
export class Store {
  async get(key); async set(key, value); async update(key, fn); async list(prefix)
}

// lib/longtask/checkpoint.js
export async function saveCheckpoint(round, state)
export async function loadCheckpoint(projectId)
export async function decideNext(round, acceptance) // -> 'continue' | 'done' | 'blocked' | 'retry'
```

## Invariants (must hold across all modules)

1. One DirectWork task is executed at most once. Claim is atomic; a lease is
   renewed while running; a duplicate claim is a no-op.
2. A crash/restart never starts a second parallel attempt for a non-terminal
   task. Recovery reads the checkpoint and the previous session first.
3. Every round persists a checkpoint before releasing its lease.
4. No paid model is ever selected as a fallback.
5. Existing DirectWork production data is only touched through documented
   worker APIs; retention changes are additive and reversible.
6. All user-facing text is short, localized (zh/en), and never contains secrets.
7. Every claim in a round report is tagged PASS / PARTIAL / FAIL / NOT_TESTED
   with the command or file that proves it.

## Testing contract

- Unit tests: `node --test test/unit/**`.
- Plugin checker: `node $DSH_HOME/skills/dsh-go-plugin/kit/bin/check.mjs <pkg> --load`.
- Integration: `node --test test/integration/**` against a local DirectWork
  instance or a fake server that implements the documented protocol.
- Real-device E2E: only on the actual phone, with the actual app; a simulated
  test may never be labelled Android acceptance.

## Round merge rule

Each agent commits on its own branch `rd/<agent>-<topic>`. The Lead merges in
dependency order (A/B/D/E foundations before C, C before F's E2E), runs the full
test suite on the integration branch, and records the SHA in the round report.
