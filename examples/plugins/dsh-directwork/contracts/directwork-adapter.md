# DirectWork adapter contract

Owner: agent-b (R01-B). Status: proposed, implementable against the current
DirectWork repo at `/root/workspace/DirectWork` (read-only reference, HEAD
`ce878bb15` per `docs/baseline/DIRECTWORK-AUDIT.md`). Aligned with
`docs/DECISIONS.md` (R02); §6 verifies each decision against code and names the
two places where the evidence narrows a decision.

This contract turns the DirectWork audit into the exact surface `dsh-directwork`
reuses. It does **not** introduce a new dispatch platform: every queue operation
below is an existing DirectWork RPC or column, and every addition is marked
`[dsh]` (owned by dsh-directwork, never written into DirectWork's schema).

Reference implementation and executable proof:
`tests/fake-directwork/` (`queue-client.mjs`, `work-client.mjs`,
`worker-registry.mjs`, `policy.mjs`, `fake-directwork-server.mjs`,
`adapter.test.mjs`).

---

## 0. Scope boundary (D2): the plugin never holds the Supabase PAT

The plugin runtime path is **only** loopback HTTP to the `directwork-node` on
this phone (`127.0.0.1:8787`), exactly like the existing
`deepseek-harness-directwork-plugin` client
(`plugins/deepseek-harness-directwork-plugin/src/client.ts`). The node owns the
Supabase credential and runs the claim/step/heartbeat loop.

Therefore:

- `queue-client.mjs` is a **node-side protocol conformance double**, used to
  prove the SQL/row mapping against a fake database. It is not loaded by the
  plugin and must never receive a real PAT.
- The plugin-facing adapter is `work-client.mjs` (local work plane) plus the
  `[dsh]` records in `worker-registry.mjs`.
- Claim/step/heartbeat operations in §1-§2.6 are what the **node** does on the
  phone's behalf; the plugin observes their durable result through :8787 and
  never writes Supabase rows itself.

---

## 1. Verified queue surface

Read from the repository, not inferred. Line references are to those files.

### 1.1 Tables

| Relation | Columns (verified subset) | Source |
|---|---|---|
| `public.directwork_tasks` | `request_id uuid PK`, `node text`, `dw_text text NOT NULL`, `status text NOT NULL DEFAULT 'published'` (check `published,claimed,running,succeeded,failed`), `claimed_by text`, `job_id text`, `checkpoint text`, `message text`, `progress jsonb`, `result jsonb`, `created_at timestamptz`, `updated_at timestamptz`; production also has `slots_log text` | `supabase/migrations/20260920080000_directwork_rdc_transport_v1.sql:4-18`; `slots_log` in `20261012110000_..._rpcs.sql:62-72` |
| `public.directwork_task_events` | `event_id bigint identity PK`, `request_id uuid FK -> tasks ON DELETE CASCADE`, `node text`, `job_id text`, `status text NOT NULL`, `checkpoint text`, `message text`, `progress jsonb`, `content jsonb`, `created_at timestamptz` | same migration `:23-34` |
| `directwork_auth_private.worker_poll_pulse` | `node text PRIMARY KEY CHECK (node IN ('DEBIAN','ODA','O87','MAC'))`, `last_claim_poll_at timestamptz NOT NULL` | `docs/rd/native-scoped-data-auth/worker_poll_pulse.sql:30` |
| `public.directwork_screenshots` | `node,slot` PK, `image_data bytea`, `content_type`, `width`, `height`, `bytes`, `request_id`, `job_id`, `captured_at`; 5 slots/node, 1 MiB | `20260920080000_..._v1.sql:130-146` |
| `directwork_auth_private.session_scopes` / `dispatch_roster` | scoped-token identity (`sub, role, request_id, node, payload_sha256, expires_at`) | `docs/rd/native-scoped-data-auth/dispatch_roster.sql:81-117` |

Read-only projections (views): `directwork_dispatch_readiness`,
`directwork_task_receipts`, `directwork_dispatch_events`
(`docs/rd/native-scoped-data-auth/*.sql`).

### 1.2 RPCs

| RPC | Contract |
|---|---|
| `directwork_task_claim_batch(p_node text, p_limit int DEFAULT 4) RETURNS SETOF directwork_tasks` | node allow-list **`ODA,O87,UL7,MAC,DEBIAN`**; `limit` clamped to `0..4`; `SELECT ... WHERE status='published' AND (node=p_node OR (node IS NULL AND p_node IS DISTINCT FROM 'DEBIAN')) ORDER BY created_at,request_id FOR UPDATE SKIP LOCKED LIMIT p_limit`; then `UPDATE ... status='claimed', claimed_by=p_node, updated_at=now()` and a `CLAIMED` event. Also upserts the poll pulse (15 s throttle, only for the 4 inventory nodes). `worker_poll_pulse.sql:38-71` |
| `directwork_task_claim(p_node)` | single-row claim, allow-list **4** (`ODA,O87,UL7,MAC`). `20261012080000_..._claim_rpcs.sql:13-30` |
| `directwork_task_step(p_request uuid, p_node, p_status, p_checkpoint, p_message, p_progress, p_job_id, p_result) RETURNS boolean` | allow-list 4; status allow-list `claimed,running,succeeded,failed`; `UPDATE ... WHERE request_id=p_request AND (claimed_by=p_node OR claimed_by IS NULL)`; `FALSE` when not found; event insert; terminal step also writes `slots_log` from `result->>'slot_log'` (`20261012110000_..._rpcs.sql:36-85`) |
| `directwork_task_step_batch(p_steps jsonb)` | batch form used by the consumer. Returns one row per input step: `{request_id, applied boolean}`. The consumer treats a 2xx as unproven until every row is `applied`. `internal/supabasetransport/consumer.go:flushDBSteps` |
| `directwork_task_publish(p_node text, p_dw_text text) RETURNS jsonb` | allow-list **4**; rejects empty and > 1 MiB; returns `DIRECTWORK_TASK_PUBLISH_V1 {ok, request_id, node, status}`. `20261012090000_..._publish_rpc.sql:15-...` |
| `directwork_sql_log`, `directwork_slot_log` | MAC-aware log readers (`20261012110000_..._rpcs.sql`). |

Publish also fires `pg_notify('directwork_task_published', request_id)` through
the `directwork_tasks_notify_published` trigger
(`20260920080000_..._v1.sql:109-125`). It is only a wake signal; the claim RPC
is still the authority.

### 1.3 Node allow-list and slot cap

- Claim/step/publish accept only the four inventory keys, with `DEBIAN` added for
  `claim_batch`. The roster and scoped tokens also use
  `MAC,ODA,O87,DEBIAN` (`dispatch_roster.sql:117-180`). There is no `UL7` in the
  scoped-token path.
- Go's `validNode` accepts any DNS-like hostname
  (`internal/supabasetransport/consumer.go:720-728`), but the database rejects
  anything outside the allow-list. The adapter must therefore fail early with
  `invalid_node` rather than let a request round-trip.
- Slots: consumer default 4, hard cap 4 (`consumer.go:29,63-70`), claim limit
  also clamped to 4.

### 1.4 Windows and clock

| Window | Value | Source |
|---|---|---|
| claimed row with `checkpoint IS NULL` -> republish | 60 s | `consumer.go:31`, `reapClaimedOrphans` |
| accepted-but-never-started | 90 s | `consumer.go:30` |
| claimed/running with no progress -> `failed/STALE` | 15 min (`FollowStaleAfter`) | `consumer.go:66`, `reapStale` |
| old-generation running row -> `failed/ORPHANED` | generation mismatch | `consumer.go:306-321` |
| poll-pulse freshness (readiness) | 45 s | `worker_poll_pulse.sql:94` |
| poll-pulse write throttle | 15 s | `worker_poll_pulse.sql:53-57` |

All lease math uses the **database clock** (`now()`, `statement_timestamp()`).
The adapter never uses the phone clock for reclaim decisions.

### 1.5 Heartbeat representation

The only Supabase-visible heartbeat is the poll pulse: **one row per node**,
`node` is the primary key, `last_claim_poll_at` is the latest poll. The readiness
view still reports `worker_heartbeat = 'NOT_REPORTED'`; the real signal is
`worker_claim_poll_state` (`FRESH_CLAIM_POLL` / `STALE_CLAIM_POLL`) plus
`last_claim_poll_at` (`worker_poll_pulse.sql:89-95`).

Consequence for "unique Worker ID per phone": the pulse key is a *node key* from
a five-value allow-list, so it cannot identify nine phones. The unique device
identity must live in dsh-directwork's own storage; the DirectWork node key is a
queue address, not a device id (§2.1).

---

## 2. Adapter model

### 2.1 Worker identity

```
WorkerId      = stable UUID generated once per install, stored in DSH storageDomain
                (never derived from a secret, never sent as a credential)
DeviceLabel   = human name, e.g. "phone-b"
QueueNodeKey  = one of ODA|O87|UL7|MAC|DEBIAN, from configuration
```

- One WorkerId per phone; two processes on one phone must share it (single
  writer per key is enforced by the DSH store, not by DirectWork).
- The queue address is `QueueNodeKey`; several phones may share one key because
  the database only has five. They are still distinguished by WorkerId in
  reports, leases and dedup records.
- `DEBIAN` is a special pool: it can claim only rows addressed to `DEBIAN` and
  never the shared (`node IS NULL`) pool (`worker_poll_pulse.sql:63`). Other
  nodes can claim their own rows plus the shared pool.
- A claim request is `claimBatch({limit <= min(slots, 4)})` and never invents a
  node key.

### 2.2 Heartbeat

`[dsh]` device heartbeat row, keyed by WorkerId, one latest row per device:

```json
{"worker_id":"...","device_label":"phone-b","state":"online|idle|busy|offline",
 "online":true,"capacity":4,"active_tasks":1,"queue_node":"DEBIAN",
 "updated_at":"2026-12-11T06:00:00Z"}
```

Upsert semantics: the key is WorkerId, so the new row replaces the old one; no
history rows. The DirectWork-visible part is the poll pulse, written by the claim
RPC itself (never written directly by the adapter): one row per QueueNodeKey,
refreshed at most every 15 s, fresh for 45 s. `claimPollState()` reads it for
diagnostics only.

State machine: `offline -> online -> idle -> busy -> idle` and any state
`-> offline`; `offline -> busy` is invalid. Lease loss or a failed heartbeat
forces `offline` (tested in `adapter.test.mjs`).

### 2.2.1 Status transitions

| State | Enter when | Leave when |
|---|---|---|
| `offline` | start, heartbeat failure, lease lost, app stopped | heartbeat succeeds |
| `online` | heartbeat succeeded, no slot work | first idle tick / claim |
| `idle` | no owned task | claim returns a task |
| `busy` | at least one owned task | all owned tasks terminal |

The worker state is a local projection; DirectWork task status is authoritative
for a task and is mapped in §2.5.

### 2.3 Atomic claim

The **node's** Supabase consumer calls the existing RPC; the plugin never
re-implements the lock:

```sql
select request_id,dw_text from public.directwork_task_claim_batch('DEBIAN',1)
```

`FOR UPDATE SKIP LOCKED` inside the RPC guarantees two concurrent claimers get
disjoint rows (`worker_poll_pulse.sql:63`). Mapping:

1. `request_id` -> task id; `dw_text` -> opaque instruction (parsed by the
   dispatch layer, never executed as a shell string).
2. Claimed rows become `claimed` with `claimed_by = QueueNodeKey` and a
   `CLAIMED` event.
3. Limit is `min(configured slots, 4)`; zero means no request.
4. A concurrent-claim test in `adapter.test.mjs` asserts four pool tasks
   claimed by two clients yield four distinct ids.

Plugin side: the node dispatches the claimed `dw_text` to its local script
ingress, which creates a durable Work. The plugin reads that Work through
`GET /v1/work` (or receives it as the command it executes) and owns the
`[dsh]` lease/dedup records for it. If the plugin needs to submit work itself,
it uses `POST /v1/work` on loopback with a `dispatch_id`.

### 2.4 Targeted vs auto assignment

| Intent | Mechanism | Status |
|---|---|---|
| device target | `directwork_tasks.node = QueueNodeKey` (or NULL for the shared pool) | exists |
| auto assignment | `node IS NULL`, claimed by any non-`DEBIAN` node | exists |
| project target | no queue column; encode `project_id` in the `dw_text` payload envelope and in dsh's dedup key | `[dsh]` |
| conversation target/resume | no queue column; payload carries `conversation_id`/`resume_session_id`; DSH owns conversation state | `[dsh]` |

The adapter must not invent a `project` column or rely on the local :8787
`project` field for routing: `machine`/`project` on the local work record are
affinity metadata, not cross-device routing
(`docs/baseline/DIRECTWORK-AUDIT.md` §1.3). Project and conversation targeting
live in the payload envelope:

```json
{"schema":"dsh-directwork.dispatch.v1","project_id":"Demo","round":"r01",
 "task_id":"impl","conversation_id":"...","resume_session_id":"...",
 "instruction":"...","limits":{"timeout_sec":3600}}
```

`dw_text` is limited to 1 MiB by the publish RPC; the envelope is bounded well
below that.

### 2.5 Status mapping and completion

| DirectWork | Adapter state |
|---|---|
| `pending` (work) / `published` (task) | `queued` |
| `claimed` | `assigned` |
| `running` | `executing` |
| `succeeded` + receipt `complete`/`EVIDENCE_COMPLETE` | `done` |
| `succeeded` without receipt | `done_unverified` |
| `failed` with `exit_code > 0` + started/finished | `failed_retryable` |
| `failed` without a confirmed exit, watchdog, STALE/ORPHANED | `failed_uncertain` |
| `timed_out` | `failed_uncertain` |
| `cancelled` | `cancelled` |

Rules: a 202 is admission, not completion. Retry is allowed only for
`failed_retryable`; an uncertain attempt is never retried (DirectWork's own
retry admission enforces the same rule). A dispatch id with a changed payload is
a conflict, never a retry.

### 2.6 Steps, progress and reports

Progress is written only through `directwork_task_step` /
`directwork_task_step_batch` (`status` in `claimed,running,succeeded,failed`).
The step payload is the DirectWork `dbStep` shape:

```json
{"request_id":"uuid","node":"DEBIAN","status":"running","checkpoint":"STARTED",
 "message":"...","progress":{"phase":"dispatch","slot":1,"generation":"pid@ts"},
 "job_id":"","result":null}
```

A step is acknowledged only when the batch receipt has the same length, the same
request ids in order, and `applied=true` for every row. A 2xx with a bad receipt
is an error, not an ack (never blindly replay).

`[dsh]` report projection: a bounded record per `(scope, scope_id, round)` with
`scope in {agent, project}`:

- same round overwrites the previous record;
- at most **5** round records per agent and per project (oldest round evicted);
- the record contains `round,state,summary(<=500),evidence[<=10](<=200 each),metrics(scalars)`.

This projection is maintained by dsh-directwork (storageDomain), not by
mutating DirectWork rows: DirectWork has no report table and no API to append
caller events (`docs/baseline/DIRECTWORK-AUDIT.md` §4.3). The only report that
reaches Supabase is a step `message`/`progress`/`result` summary, subject to §2.8.

### 2.7 Lease and dedup records are never deleted

- `[dsh]` lease record: `{task_id, holder, state: active|released|expired,
  acquired_at, expires_at, released_at, renewals}`. Release and expiry set a
  state; the row stays as history. A second holder is rejected while active.
- `[dsh]` dispatch dedup record: `{dispatch_id, payload_sha256, work_id,
  first_seen_at}`. First binding wins; identical content is a replay, different
  content is a conflict. Never removed, so a late replay can still be detected.
- The adapter never issues `DELETE` or `TRUNCATE` against DirectWork tables.
  DirectWork task/event rows are the durable evidence and are kept.

### 2.8 No full conversation logs in Supabase

Policy (`policy.mjs`), enforced before any step is written:

- forbidden keys at any depth: `transcript`, `conversation`, `chat_history`,
  `messages`, `prompt`, `completion`, `tool_calls`, `reasoning`, `thinking`;
- strings <= 2000 chars and <= 40 lines; arrays <= 100 items; depth <= 6;
- credential-looking strings (`sbp_…`, `sk-…`, `ghp_…`, JWTs, `Bearer …`) are
  redacted;
- only `buildWorkReport()` output may be put in `result`/`progress.report`.

Reason: Supabase rows are long-lived and shared; full model context is both a
privacy leak and unbounded storage. The `dw_text` instruction is the only
full-text field, and it is the dispatcher's task text, not a conversation log.

### 2.9 Error policy

| Condition | Action |
|---|---|
| 401/403 | stop, mark worker `offline`, surface "credential rejected"; never retry with another credential |
| 429 | back off (`Retry-After` + jitter), keep the claim loop idle |
| network/5xx | exponential backoff 1,2,4,… cap 30 s; claim and submit are idempotent |
| `invalid node` | configuration error, fail fast before the request |
| step receipt mismatch/not applied | do not ack, do not replay blindly; reconcile the task row |
| `409` on submit | fetch by dispatch id, compare digest, never overwrite |
| `400 cannot be retried` | mint a new attempt key (`…-a2`), keep evidence links |

---

## 3. Reusable client methods

Existing DirectWork clients (`plugins/deepseek-harness-directwork-plugin/src/client.ts:89-97`):

`nodeStatus`, `secretDispatch`, `macroList`, `macroDescribe`, `macroRun`,
`workStatus`, `workEvents`, `workArtifacts`, `workCancel`.

Missing and added by this adapter (`work-client.mjs`): `submitWork`,
`retryWork`, `workReceipt`, `localExec`, `supabaseSlots`, `waitForTerminal`,
`makeDispatchId`, `mapWorkState`, `retryDecision`. The harness bridge also
exposes read-only execution projections
(`harness/bridge/src/directwork-execution.ts`) and the capability runtime
(`native-surfaces.ts`), which dsh-directwork may read but not re-implement.

---

## 4. Credential reality (checked 2026-12-11, this device)

Per D2 the plugin holds no PAT; this section is about the **node's** credential,
which the adapter only ever observes indirectly. No secret was read or printed;
only names and existence were checked.

- Environment variables (names): `SUPABASE_ACCESS_TOKEN` **unset**,
  `DIRECTWORK_KEY_TOKEN_PATH` **unset**, `DIRECTWORK_SUPABASE_SYSTEMD_CREDENTIAL`
  **unset**, `DIRECTWORK_SUPABASE_NODE_KEY` **unset**, `SUPABASE_URL` **unset**,
  `PROGRAMDATA` **unset**.
- Credential database: on non-macOS the resolver uses
  `$PROGRAMDATA/DirectWork/data/directwork.db` (fallback `C:\ProgramData\...`,
  `gotoolcredential/directwork_db_path_other.go`), table
  `local_credentials(provider,name,secret_blob,status,updated_at)` with
  `provider='supabase'`, `name='SUPABASE_ACCESS_TOKEN'`. **No such database
  exists here.**
- `Key-Token.md` candidates are Windows paths
  (`gotoolcredential/supabase_key_token.go`); `DIRECTWORK_KEY_TOKEN_PATH` is
  unset, so none is configured. Files with that name exist under `/sdcard`
  (e.g. `/sdcard/ADM`, `/sdcard/AI-Work/...`, `/sdcard/Download/Telegram/...`),
  but they were **not read** and are not on any configured path.
- Network: `api.supabase.com:443` is reachable (TCP connect succeeded).
- Project ref: discovered at runtime from `GET /v1/projects` by matching the
  project named `DirectWork` (`consumer.go:discoverProject`), or constrained by
  `DIRECTWORK_SUPABASE_PROJECT_REF`.

**Missing condition for live Supabase:** a Supabase access token provisioned
through one of the documented sources (`SUPABASE_ACCESS_TOKEN` in the credential
DB, a systemd credential, or `DIRECTWORK_KEY_TOKEN_PATH` pointing at an existing
`Key-Token.md`), plus (optionally) the project ref. Without it, no live query is
possible; this round is **NOT_TESTED** against the live database. Never copy a
token into a file, log or report.

---

## 5. Acceptance for the adapter

PASS requires, in `adapter.test.mjs` (`node --test`):

1. claim SQL is byte-compatible with DirectWork and rows map correctly;
2. concurrent claims are disjoint;
3. node allow-list rejection happens before any HTTP request;
4. slot cap is 4;
5. poll pulse is one row per node, 15 s throttle, 45 s freshness;
6. step-batch receipt mismatch is not acknowledged;
7. publish/bound-publish idempotency and conflict;
8. orphan/stale reaping honours owned ids and windows;
9. work submit idempotency, conflict, cancel, retry admission, terminal wait,
   artifact/receipt exposure and the complete state table;
10. worker states, heartbeat upsert, lease history, dedup history, 5-report cap
    and the no-conversation-log policy.

Items 1-8 exercise the node-side protocol double; items 9-10 exercise the
plugin-facing adapter. Live Supabase and real Android execution stay
**NOT_TESTED** until a credential and a second device exist.

---

## 6. Verification of `docs/DECISIONS.md`

Each decision was checked against the code; nothing is trusted because it was
written down.

| # | Decision (short) | Verdict | Evidence / caveat |
|---|---|---|---|
| D1 | loopback `directwork-node` on `127.0.0.1:8787` is the execution substrate | **PASS** | `:8787` is the execution/completion authority and the default listen is `127.0.0.1:8787` (`cmd/directwork-node/main.go:72`); the plugin's existing client is loopback-only (`client.ts:45-57`). |
| D2 | plugin holds no Supabase PAT; the node owns the credential | **PASS (boundary)** | `internal/gotoolcredential` is only reached from the node/transport code; the existing plugin client only calls :8787 routes. Consequence: queue/claim/heartbeat code in `queue-client.mjs` is node-side, not plugin-side (§0). |
| D3 | claim as the existing `DEBIAN` node key on this phone | **PARTIAL** | `DEBIAN` is a valid claim key (`worker_poll_pulse.sql:46`), but the claim SQL skips the shared pool for DEBIAN: `(node IS NULL AND p_node IS DISTINCT FROM 'DEBIAN')` (`:63`). So dispatchers must address tasks with `node='DEBIAN'` explicitly; shared-pool auto-assignment never reaches this phone. Also `directwork_task_publish` rejects DEBIAN (`20261012090000_..._publish_rpc.sql`), so publishing from this phone uses the Debian pilot path, not that RPC. Roster/scoped tokens list `MAC,ODA,O87,DEBIAN` (`dispatch_roster.sql:117-180`). |
| D4 | plugin-owned durable lease + attempt CAS because DirectWork has no renewable lease | **PASS** | Local store has no lease and recovers only at startup (`docs/baseline/DIRECTWORK-AUDIT.md` §3.2, `store.go:429-453,684-700`); Supabase has no lease renewal either, only the 60 s orphan republish, 15 min stale fail and generation reconciliation (§1.4). The `[dsh]` lease record in §2.7 is the right owner. Backstop, not lease: `updated_at` is refreshed by every step. |
| D5 | heartbeat one row per node UPSERT; 5-slot local report ring; no production DELETE/DDL | **PASS with nuance** | `worker_poll_pulse` has `node` as PRIMARY KEY and is updated `ON CONFLICT(node)` at most every 15 s (`worker_poll_pulse.sql:30,53-57`); readiness reads it with a 45 s freshness window (`:94`). It is written only by the claim RPC, so a node that stops polling goes stale (correct). There is no report table in DirectWork, so the Supabase-side 5-report cap needs an additive `[dsh]` table: PARTIAL, matching D5. |
| D6 | project identity travels in task metadata; the queue has no project column | **PASS with nuance** | Confirmed no project column: the queue payload is only `request_id,node,dw_text` (`20260920080000_..._v1.sql:4-18`) and the publish/bound paths insert exactly those (`publisher_bound.go:72`). But there is no separate metadata/description column either: the **only** cross-device carrier is `dw_text`, so the project envelope must be embedded in `dw_text` (§2.4). The local :8787 `project`/`case_id` fields never cross devices. |
| D7 | only allowlisted free models, no paid fallback | **out of scope here** | Model selection is agent C's area; no DirectWork evidence either way. |
| D8 | outbound polling; 127.0.0.1-only engine; background keepalive; capacity 2 (max 4) | **PASS (queue side)** | Claim is poll-based (`FOR UPDATE SKIP LOCKED` RPC, no inbound route); the control plane `:3081` is LAN-only but is not an inbound dispatch path. Background/lock-screen behaviour is agent D's real-device evidence, not verifiable here. |

No decision is fully contradicted, but D3 and D6 are narrower than their
wording: DEBIAN cannot receive shared-pool work, and `dw_text` is the only
metadata carrier.
