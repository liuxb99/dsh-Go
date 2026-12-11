# R01-B: DirectWork main dispatch protocol and reuse surface

- Task: `t2` / round R01 / Agent B (DirectWork integration)
- Date: 2026-12-11 (Asia/Taipei)
- Branch / worktree: `rd/b-directwork` at `/root/workspace/dsh-directwork-wt/agent-b`
- Audited repository: `/root/workspace/DirectWork`, module `github.com/liuxb99/DirectWork`, Go 1.24, `master` HEAD `ce878bb15`
  (working tree otherwise clean; one untracked Windows-ism `cmd/directwork-node/C:\ProgramData/` was left untouched)
- Prior audit read first and re-verified: `dsh-directwork/docs/baseline/DIRECTWORK-AUDIT.md` (audit for the earlier
  `dsh-project-goal` effort, HEAD `ce878bb15`). Its line citations were re-checked against the current tree; every
  citation reused in this report was confirmed independently.
- Method: static reading of Go source + SQL contract snapshots + Chinese design docs, plus **isolated local execution**
  (node built to `/tmp`, run on `127.0.0.1:18787-18789` with throwaway `-data`), and focused Go unit tests.
  **The production Supabase project was not contacted**; no production row was read or written by this audit.

Evidence tag legend (charter rule): every claim carries `PASS`, `PARTIAL`, `FAIL` or `NOT_TESTED`.
`PASS (static)` means the claim is proven by source/SQL at a cited file:line but the runtime path was not exercised;
`PASS (local)` means it was executed on the throwaway local node. Production behaviour is `NOT_TESTED` throughout
because this audit is read-only and never connected to the live database.

---

## 0. Verdict

DirectWork is reusable as the execution substrate, but **it is not a drop-in worker-lease service for DSH**:

1. **Claim is atomic and proven** at the database level (`FOR UPDATE SKIP LOCKED` + `UPDATE` in one RPC transaction,
   `worker_poll_pulse.sql:14-20,63-69`). `PASS (static)`
2. **There is no registration handshake and no per-worker authentication** on the local `:8787` API. Identity is a
   text `node` key, and the database only accepts five founding keys (`ODA/O87/UL7/MAC/DEBIAN`) for claim.
   `PASS (static)` / DSH node identity is a `PARTIAL` fit.
3. **There is no lease, no lease token and no renewal API.** Liveness is `directwork_tasks.updated_at`; recovery is
   age-based (`60 s` pre-dispatch orphan, `15 min` stale) and generation-based on process restart.
   `PASS (static)`; a formal renewable lease is `FAIL`.
4. The **heartbeat is already a single row per node** (`worker_poll_pulse`, `PRIMARY KEY(node)`), so requirement
   "keep only the latest heartbeat" is satisfied by reuse, not by a new table. `PASS (static)`
5. **Work reports have no project dimension and no retention mechanism.** `directwork_tasks` + `directwork_task_events`
   grow forever; deleting rows would cascade events and break the receipt projection. A safe 5-report cap needs an
   additive, DSH-owned ring (or local-only storage), which requires a production DDL decision by the user.
   `PARTIAL` for design, `NOT_TESTED` for any production change.
6. A **local DirectWork instance can be built and run on this phone** for tests with no network and no Supabase
   credential. `PASS (local)`

---

## 1. Worker / node registration, authentication and claim

### 1.1 There is no registration handshake

A node becomes visible only because it acts:

- LAN visibility: peers poll `GET <peer>/v1/node/status` (`internal/cluster/cluster.go`, `internal/api/server.go:79,191-214`).
- Supabase visibility: the node writes rows carrying its `node` key; the claim RPC records a poll pulse
  (`worker_poll_pulse.sql:49-61`).
- Harness registry: a static JSON registry lists node profiles (`GET /v1/harness/nodes`, `internal/api/server.go:104`).

No `register()` endpoint, no node table insert, no certificate issuance exists. `PASS (static)`

### 1.2 Node identity

| Fact | Evidence | Tag |
|---|---|---|
| Consumer node key = `DIRECTWORK_SUPABASE_NODE_KEY` (trim+upper) if set, else hostname-derived | `cmd/directwork-node/main.go:43-53` | PASS (static) |
| macOS is hard-coded to `MAC` when the env var is unset | `cmd/directwork-node/main.go:51-52` | PASS (static) |
| Founding hostnames map to `ODA/O87/UL7`; anything else becomes the upper-cased hostname | `cmd/directwork-node/chatgpt_mailbox.go:22-37` | PASS (static) |
| Go-side node validation accepts any DNS-like hostname | `internal/supabasetransport/consumer.go:720-731` | PASS (static) |
| **The database claim RPC rejects any key outside `ODA/O87/UL7/MAC/DEBIAN`** | `worker_poll_pulse.sql:12,46`; `supabase/migrations/20261012080000_directwork_mac_node_claim_rpcs.sql:20` | PASS (static) |
| On this phone the default key resolved to `LOCALHOST` (observed in local run) | `/tmp/dw-audit-node.log`; `GET /v1/node/status` → `machine:"localhost"` | PASS (local) |

Consequence: a DSH node on Android that does not set `DIRECTWORK_SUPABASE_NODE_KEY` gets key `LOCALHOST` and the claim
RPC raises `invalid node`. It must claim under one of the five keys (in practice `DEBIAN` is the only non-founding
choice) or the RPC/constraint must be extended with owner approval. Claim `PARTIAL`, database `FAIL` for arbitrary keys.

### 1.3 Authentication

| Surface | Auth | Evidence | Tag |
|---|---|---|---|
| Local `:8787` work/script/status API | **none** | route table `internal/api/server.go:77-172`; only `withHeaders` wrapper `:174-180` | PASS (static) |
| `POST /v1/lark/actions/local-exec` | `Authorization: Bearer <token>` (fails closed when unconfigured) | `internal/api/lark_actions.go:25`, test `internal/api/lark_actions_test.go:10-16` | PASS (static) |
| Control plane `:3081` | none, but loopback/RFC1918 only | `cmd/directwork-node/control_proxy.go:23-24` | PASS (static) |
| Supabase Management API (`api.supabase.com`) | account-level PAT, `Authorization: Bearer sbp_...` | `internal/gotoolcredential/supabase.go:16,28-33`; `internal/supabasetransport/consumer.go:664-690` | PASS (static) |
| Supabase PostgREST (bound publish / history) | short-lived scoped JWT + publishable key | `internal/supabasetransport/postgrest_dispatch.go:20-32,70-115`; `docs/rd/native-scoped-data-auth/dispatch_roster.sql` | PASS (static) |
| Supabase SQL RPCs (`claim`, `step`, `publish`) | `service_role` / `postgres` only | `supabase/migrations/20261003043000_directwork_rpc_observability_v1.sql:72-76` | PASS (static) |

Token source resolution order (`internal/gotoolcredential/supabase_key_token.go:21-46`):

1. Linux systemd credential when `DIRECTWORK_SUPABASE_SYSTEMD_CREDENTIAL=1` (`:17-27`).
2. Platform keychain (`platform-keychain`).
3. DirectWork SQLite credential DB `local_credentials` (`directwork-db`), read-only, encrypted blob.
4. `Key-Token.md` candidate files, e.g. `C:\AI-Template\Key-Token.md` or `$DIRECTWORK_KEY_TOKEN_PATH` (`:48-62`).

The token is a **project-account token**: it can run arbitrary SQL through the Management API. It is not a
per-worker capability. `PASS (static)`; this is the main security concern of §6.

### 1.4 Claim path

- Consumer has 4 slots by default, hard cap 4 (`consumer.go:29,63-69`).
- Each idle slot calls `takeClaimedTask` (`consumer.go:232-247`), which batches a claim of up to the idle-slot count.
- The claim is one Management-API SQL statement:
  `select request_id,dw_text from public.directwork_task_claim_batch('<node>', <limit>)`
  (`consumer.go:385-396`).
- The RPC locks eligible `published` rows with `FOR UPDATE SKIP LOCKED`, updates them to `claimed`, inserts a
  `directwork_task_events` row, and returns them in one transaction (`worker_poll_pulse.sql:63-69`).
- A claimed task is then dispatched to the local `:8787` `/v1/script` and followed there
  (`consumer.go:248-293,401-434,446-575`).

### 1.5 Worker protocol headers and idempotency keys

Local dispatch (`POST /v1/script`, `internal/api/dw_script_ingress.go:15-95`):

| Item | Contract | Evidence | Tag |
|---|---|---|---|
| `X-DirectWork-Request-ID` | required, 8-96 chars, the Supabase `request_id` UUID in practice | `dw_script_ingress.go:20-25` | PASS (local) |
| `X-DirectWork-Node` | required, upper-cased node key | `dw_script_ingress.go:21,26-27` | PASS (local) |
| Body | opaque canonical `.dw` text, max 256 KiB | `dw_script_ingress.go:29` | PASS (local) |
| Idempotency key | `script:<request_id>` bound to the SHA of the parsed plan; identical plan → `202 replayed:true`, different plan → `409` | `internal/store/events_admin.go:41-66`; `dw_script_ingress.go:45-93` | PASS (static) |
| Accepted response | `{"ok":true,"schema":"directwork.script.accepted.v2","request_id","node","actions","action_count","result_url","log_url"}` | `dw_script_ingress.go:86-94`; observed locally | PASS (local) |
| Result | `GET /v1/script/{request_id}` → `directwork.script.result.v2` with `status`, `terminal`, `steps`, `final_steps`, `outputs`, `errors` | `internal/api/dw_script_result.go:25`; observed locally | PASS (local) |
| Log | `GET /v1/script/{request_id}/log` | `dw_script_result.go:94`; observed locally | PASS (local) |

Publish idempotency is separate and keyed by `request_id` + payload digest:
`insert ... on conflict (request_id) do nothing` then exact read-back
(`internal/supabasetransport/publisher_bound.go:64-92`), and the PostgREST path adds a durable intent reservation
(`postgrest_dispatch.go:105-160`). `PASS (static)`

---

## 2. Task lifecycle

### 2.1 State machine

Local queue (`internal/model/work.go:7-15`; verified in `internal/store/store.go`):

```
pending --claim--> claimed --start--> running --exit 0--> succeeded
                                           \--exit!=0--> failed
                                           \--timeout--> timed_out
                                           \--cancel---> cancelled
failed --retry(confirmed exit>0)--> pending
claimed|running --process restart--> failed (startup recovery)
```

Supabase queue (`directwork_tasks.status`, constraint in
`supabase/migrations/20260920080000_directwork_rdc_transport_v1.sql:8-10`):
`published -> claimed -> running -> succeeded|failed`, with `published` re-entry only through orphan recovery
(`consumer.go:352-368`). `slots_log` is written atomically with the terminal step
(`supabase/migrations/20261012110000_directwork_terminal_slots_log_mac_log_rpcs.sql:34-75`). `PASS (static)`

### 2.2 Stage-by-stage

| Stage | Mechanism | Evidence | Tag |
|---|---|---|---|
| **Submit** | Local: `POST /v1/work` (durable admission, `202`). Supabase: `directwork_task_publish(node,dw)` or `POST /v1/supabase/tasks[/idempotent]`, or PostgREST INSERT with dispatcher JWT | `internal/api/server.go:131,251-350`; `supabase/migrations/20261012090000_directwork_mac_node_publish_rpc.sql:15-75`; `cmd/directwork-node/supabase_publish.go:18-50`; `publisher.go:45-95` | PASS (static) |
| **Queue** | `directwork_tasks` row `status='published'`; local store `pending` | `20260920080000...sql:4-18`; `store.go:636-664` | PASS (static) |
| **Claim** | Local: in-process mutex + oldest pending. Supabase: `FOR UPDATE SKIP LOCKED` + `UPDATE ... status='claimed'` in one RPC | `store.go:636-664`; `worker_poll_pulse.sql:63-69` | PASS (static) |
| **Lease / renew** | **No lease object and no renew RPC.** `updated_at` is bumped by each step and is the only liveness signal. Local `Heartbeat` is in-memory only and deliberately not persisted | `store.go:684-700`; `directwork_task_step` sets `updated_at=now()` (`20261003043000...sql:49`) | FAIL for a formal lease |
| **Progress** | Consumer enqueues `dbStep`s and flushes them in one `directwork_task_step_batch(jsonb)` per poll tick; each applied step updates the task row and appends an event; duplicate progress fingerprints are suppressed | `consumer.go:597-660`; `20261003043000...sql:55-66` | PASS (static) |
| **Complete / fail** | Terminal step with `status=succeeded|failed`, `checkpoint=TERMINAL`, full `result` (including `slot_log`); the batch receipt `{request_id,applied}` is checked before the slot is released | `consumer.go:599-660`; `20261012110000...sql:34-75` | PASS (static) |
| **Retry** | Local: `POST /v1/work/{id}/retry`, only when the prior attempt has a confirmed failed exit. Supabase: **no retry RPC**; a failed task stays failed and a new `request_id` must be published (the connector skill says exactly this) | `store.go:720-748`; `internal/api/server.go:157`; `.agents/skills/chatgpt-directwork-connector/SKILL.md` §5 | PASS (static); Supabase auto-retry FAIL |

### 2.3 Where atomic claim is enforced / what prevents double dispatch

| Layer | Mechanism | Strength | Evidence | Tag |
|---|---|---|---|---|
| Local queue | one process owns the store; `s.mu` around `ClaimNext` | strong within one process | `store.go:636-664` | PASS (static/local) |
| Local queue across processes | none; no file lock on `directwork.json` | **unsafe if two nodes share `-data`** | `store.go:212-259`; prior audit §1.3 | PASS (static) |
| Supabase queue | row lock + status update in one RPC transaction | strong across nodes | `worker_poll_pulse.sql:63-69` | PASS (static) |
| Supabase hand-over | claim response → slot ownership is **not atomic**; it rests on the 60 s orphan bound. `claimOwnershipGuard` excludes request ids the process still owns | partial | code comment `consumer.go:252-261,345-350` | PASS (static, documented limit) |
| Capacity | at most 4 Supabase slots per node and at most 4 rows per claim | bounded | `consumer.go:29,63-69`; `worker_poll_pulse.sql:13` | PASS (static) |

### 2.4 Lease expiry and stale-claim reaping (Supabase only)

All windows use the **database clock** (`now()`/`statement_timestamp()`), not the phone clock
(`worker_poll_pulse.sql:53-57`; `consumer.go:370-383`).

| Window | Trigger | Action | Evidence | Tag |
|---|---|---|---|---|
| 60 s | `status='claimed' AND checkpoint IS NULL` and older than 60 s, excluding live-owned ids | re-publish (`status='published'`, `claimed_by=null`) + `CLAIM_RECOVERED` event | `consumer.go:31,352-368` | PASS (static) |
| 15 min | `claimed|running` with `updated_at` older than `FollowStaleAfter` | mark `failed`, checkpoint `STALE` | `consumer.go:66,370-383` | PASS (static) |
| process generation | `running` rows whose `progress->>'generation'` differs from this process | mark `failed`, checkpoint `ORPHANED` | `consumer.go:306-321` | PASS (static) |
| 90 s | accepted by `:8787` but zero script steps | mark `failed`, checkpoint `ORPHANED` | `consumer.go:30,481-492` | PASS (static) |
| restart | local store startup recovery | every `claimed/running` Work → `failed` | `store.go:429-453` | PASS (static) |

Reaping runs at consumer start and every minute (`consumer.go:121-130`). It is a **recovery heuristic, not a lease**:
a slow-but-alive task older than 15 min without a step update can be failed and its local process may still run.

---

## 3. What a DSH Go client must implement to be a worker

Two viable topologies. **Recommended: B1** (thin plugin, existing node owns credentials and claims).

### B1. Plugin wraps a local `directwork-node` (recommended)

1. Start one `directwork-node` on loopback with its own `-data` dir and `-workers N` (N ≤ 4).
2. The node's Supabase consumer claims tasks under the configured node key and executes `.dw` through
   `POST /v1/script`.
3. The plugin submits its `.dw` payload to `http://127.0.0.1:8787/v1/script` with the two headers and follows
   `GET /v1/script/{id}` / `/log` / `/v1/local/jobs/{job}/receipt`.
4. The plugin reads capacity from `GET /v1/supabase/slots` (`cmd/directwork-node/supabase_slots.go:12-25`) and
   local runtime status from `GET /v1/node/status`.
5. Credentials never enter the DSH process.

This is `PASS (local)` for the local half (verified below) and `NOT_TESTED` for the Supabase half.

### B2. Plugin embeds worker logic (Go)

If the plugin claims directly, it must implement:

| Requirement | Exact contract |
|---|---|
| Node key | `DIRECTWORK_SUPABASE_NODE_KEY` (must be an allowed DB key, e.g. `DEBIAN`) |
| Credential | resolve account PAT as in §1.3; never log it; never ship it in the plugin |
| Claim | `select request_id,dw_text from public.directwork_task_claim_batch('<node>',<limit≤4>)` via `POST https://api.supabase.com/v1/projects/<ref>/database/query` |
| Dispatch | `POST http://127.0.0.1:8787/v1/script`, headers `X-DirectWork-Request-ID`, `X-DirectWork-Node`, `Content-Type: text/plain; charset=utf-8`, body ≤ 256 KiB |
| Follow | `GET /v1/script/{id}`, `GET /v1/script/{id}/log`, `GET /v1/local/jobs/{job}/receipt`, `.../stdout`, `.../stderr` |
| Progress / terminal | `select * from public.directwork_task_step_batch('<json array of steps>')`; step fields `request_id,node,status,checkpoint,message,progress,job_id,result`; status ∈ `claimed|running|succeeded|failed` |
| Heartbeat | implicit in every claim poll (the RPC UPSERTs `worker_poll_pulse` at most every 15 s); there is no separate heartbeat endpoint |
| Capacity | `SlotsStatus` (`ConfiguredSlots`, `BusySlots`, `IdleSlots`, per-slot state) exposed at `/v1/supabase/slots`; claim limit = idle slots, hard cap 4 |
| Idempotency | task identity = `request_id`; never re-publish a non-idempotent `.dw`; local `/v1/script` replay is keyed on `script:<request_id>` |
| Restart | generation string `pid@UTC`; on restart reconcile generation orphans and re-read local script state before re-dispatch |

Evidence: `consumer.go:29-33,63-71,200-293,385-434,446-575,599-660`; `worker_poll_pulse.sql:12-20`;
`main.go:43-70`; `supabase_slots.go:12-25`. Tag: `PASS (static)` for the contract, `NOT_TESTED` end-to-end.

### 3.1 DSH-side state mapping (proposal)

| DirectWork | DSH state |
|---|---|
| task `published` | queued |
| task `claimed`, no local script | claimed → open conversation |
| `STARTED` / `DISPATCH_START` / `INGRESS_RESPONSE` / `ACCEPTED` | starting |
| `SCRIPT_RUNNING` + local job | running |
| terminal `succeeded` + receipt | report + done |
| `failed` / `STALE` / `ORPHANED` / `DISPATCH_FAILED` | failed_uncertain (never blind retry) |

---

## 4. Supabase retention: heartbeat rows and work-report rows

### 4.1 Heartbeat rows

- The only heartbeat table is `directwork_auth_private.worker_poll_pulse`, `node text PRIMARY KEY`,
  `last_claim_poll_at timestamptz` (`worker_poll_pulse.sql:30-37`). One row per node by construction.
- The claim RPC UPSERTs it at most once per 15 s, guarded by an advisory transaction lock and a 25 ms lock timeout
  (`worker_poll_pulse.sql:49-61`). It never inserts a second row for the same node.
- The readiness view reads `worker_claim_poll_state` (`FRESH_CLAIM_POLL` / `STALE_CLAIM_POLL` / `NOT_REPORTED`) from
  that single row (`worker_poll_pulse.sql:93-95`).
- Local `Work.heartbeat_at` is in-memory only and never persisted (`store.go:684-700`).

**Conclusion:** "keep only the latest heartbeat" is already satisfied for the node-level heartbeat. A DSH plugin should
**not** add a new row per beat and **must not** add a new node key to `worker_poll_pulse` (the CHECK constraint allows
only `DEBIAN/ODA/O87/MAC`, `worker_poll_pulse.sql:30`; an insert with another key raises `check_violation`, which is not
caught by the RPC's exception block at `:60`). Tag: `PASS (static)` for reuse; a per-project heartbeat is `FAIL`
(no schema support).

### 4.2 Work-report rows

Where reports land today:

| Data | Table/column | Cardinality | Evidence |
|---|---|---|---|
| Current task state + final report | `directwork_tasks.result`, `slots_log`, `progress`, `message` | one row per task | `20260920080000...sql:4-18`; `20261012110000...sql:34-75` |
| Append-only step history | `directwork_task_events` (one row per applied step) | unbounded, grows per step | `20260920080000...sql:23-34`; `20261003043000...sql:47-51` |
| Screenshot evidence | `directwork_screenshots`, PK `(node,slot)`, slot 1..5, UPSERT | **fixed ring: max 15 rows** | `20260920080000...sql:130-146` |
| Read-only receipt projection | `directwork_task_receipts` view over tasks | derived, no storage | `docs/rd/native-scoped-data-auth/directwork_task_receipts.sql` |

- There is **no project column** in `directwork_tasks` or `directwork_task_events`. Project identity only exists in
  `dw_text` / `progress` / `result` JSON. The dispatch-validation doc states plainly that the queue has no
  `project_id` or `case_id` (`docs/directwork-dispatch-validation.zh-TW.md`, "歷史查詢候選" section). `PASS (static)`
- There is **no retention job, no pg_cron entry and no DELETE path** for task or event rows (grep over the repo:
  no `pg_cron`/`cron.schedule`; the only prunes are local files/backups). `PASS (static)`
- `directwork_task_events.request_id` has `ON DELETE CASCADE` (`20260920080000...sql:25`), so deleting a task row
  destroys its entire timeline. `directwork_task_receipts` joins the task row, so deletion also removes the
  production receipt. `PASS (static)`

### 4.3 How to cap at 5 reports per agent/project without breaking production

Ranked by safety:

1. **Local-only ring in the DSH plugin store (no production change).** Keep the 5 most recent reports per
   `(agent, project)` locally; publish only the current summary into the task's `result`/`progress`. This fully
   controls the DSH rows, adds zero production rows, is reversible by deleting local state. `PASS (design)`; needs
   implementation in a later round.
2. **Additive DSH-owned ring table (needs explicit user approval for DDL).** Mirror the proven screenshot ring:
   `PRIMARY KEY (agent, project, slot)` with `slot smallint CHECK (slot BETWEEN 1 AND 5)` and UPSERT
   `slot = (seq % 5) + 1`; no DELETE, no cascade, no FK to production tables, own RLS, `REVOKE ALL` from
   `anon/authenticated/service_role`. This gives exactly "max 5 per agent and per project" by construction and can
   be rolled back with `DROP TABLE`. `PARTIAL (design only, NOT_TESTED)`.
3. **Reuse `directwork_screenshots`-style ring in the existing table.** Not possible: it is bound to PNG evidence and
   `(node,slot)` only, and it is a production table owned by the existing service.
   `FAIL` as a report store.
4. **DELETE old `directwork_tasks` / `directwork_task_events` rows.** Rejected: destroys the production receipt and
   timeline, races the live consumer, and has no project scoping. `FAIL`.

Default recommendation for this round: option 1 now, option 2 only after the user explicitly approves a
production migration; never option 4.

---

## 5. Can a local DirectWork instance be run for tests?

**Yes.** Verified on this phone (Android/proot, Go 1.24.6 linux/arm64), with no network and no Supabase credential.

```bash
cd /root/workspace/DirectWork
go build -o /tmp/dw-node-audit ./cmd/directwork-node      # PASS: 3.8 s, 29 MB binary

mkdir -p /tmp/dw-audit-data
DIRECTWORK_SUPABASE_EXECUTION_ONLY=1 /tmp/dw-node-audit \
  -listen 127.0.0.1:18787 -workers 1 -data /tmp/dw-audit-data
# in another shell:
curl -s http://127.0.0.1:18787/v1/node/status
```

Observed: `HTTP_LISTEN_START addr=127.0.0.1:18787`, `/v1/node/status` returned `online:true`, `machine:"localhost"`,
`max_workers:1`; the Supabase consumer stayed inert (`initial_credential_error=... token unavailable`) and kept the
HTTP plane healthy (`/tmp/dw-audit-node.log`). `PASS (local)`

Optional control plane (LAN-only, no auth):

```bash
/tmp/dw-node-audit -listen 127.0.0.1:8787 -workers 1 -data /tmp/dw-audit-data \
  -harness-control-listen 0.0.0.0:3081 -harness-control-upstream http://127.0.0.1:8787
```

Ports (`PASS (static)`): `8787` execution/completion authority (`README.md:212-222`); `3081` storeless control/router
plane (`cmd/directwork-node/control_proxy.go:25-64`); `3080` is the DSH/Harness native plane, not DirectWork
(`control_proxy.go` snapshot, `native_3080`).

Useful environment variables:

| Variable | Effect | Evidence |
|---|---|---|
| `DIRECTWORK_SUPABASE_EXECUTION_ONLY=1` | skips publish routes and does not start the Supabase consumer | `cmd/directwork-node/main.go:54` |
| `DIRECTWORK_SUPABASE_NODE_KEY` | consumer node key (must be DB-allowed if Supabase is used) | `main.go:43-53` |
| `DIRECTWORK_NODE_ID` | local mailbox node key | `chatgpt_mailbox.go:22-25` |
| `DIRECTWORK_KEY_TOKEN_PATH` | extra Supabase token lookup path | `supabase_key_token.go:48-52` |

Tests run in this audit:

```bash
go test ./internal/supabasetransport -count=1   # ok 0.593s
go test ./internal/store ./cmd/directwork-node   # ok 2.198s / ok 0.597s
```

`PASS (local)`. Do **not** run `go test ./...` with production credentials in the environment; several tests touch
real paths and the full suite is known to have pre-existing failures (see `docs/directwork-dispatch-validation.zh-TW.md`
"候選部署核對").

---

## 6. Risks of touching production, and a strict read-only test plan

### 6.1 Risks

| # | Risk | Evidence | Severity |
|---|---|---|---|
| P1 | Account PAT grants arbitrary SQL over the production database; a bug can delete or corrupt tasks/events | `consumer.go:664-690`; `gotoolcredential/supabase.go:28-33` | Blocker |
| P2 | Unauthenticated `:8787` on LAN: any peer can submit/cancel/retry/execute | `server.go:77-172`; `lark_actions.go:25` is the only token check | High |
| P3 | Claiming as `DEBIAN` competes with the real Debian worker and can steal production tasks | `worker_poll_pulse.sql:14,63`; node key allow-list | High |
| P4 | 4 slots/node and 5 node keys cap the fleet; a sixth node cannot claim | `consumer.go:29,63-69`; `worker_poll_pulse.sql:12-13` | High |
| P5 | Deleting task rows cascades to events and breaks the receipt projection | `20260920080000...sql:25`; `directwork_task_receipts.sql` | High |
| P6 | 15-min stale reaper can fail a slow but alive task; the local process may keep running | `consumer.go:370-383` | Medium |
| P7 | Two node processes on one `-data` dir lose writes (no file lock) | `store.go:212-259` | High |
| P8 | Management API rate limit (429) throttles the shared production consumer | `consumer.go:664-690` | Medium |
| P9 | Node key CHECK mismatch: `UL7` is allowed by claim but absent from `worker_poll_pulse` | `worker_poll_pulse.sql:12,30,49` | Medium |

### 6.2 Strict read-only test plan

Allowed against production (only with an explicit read-only credential and owner approval):

1. `GET /v1/node/status` and `GET /v1/supabase/slots` on a local node that has no Supabase write path.
2. Supabase read-only RPCs / views: `directwork_task_status(uuid)`, `directwork_task_events(uuid)`,
   `directwork_task_output(uuid, int)`, `directwork_task_receipts` (dispatcher/history JWT), or a plain
   `SELECT` through the Management API after review.
3. `GET https://api.supabase.com/v1/projects` (project discovery) if the token is already available.

Forbidden in tests:

- `directwork_task_claim*`, `directwork_task_step*`, `directwork_task_publish`, any `INSERT/UPDATE/DELETE`,
  `POST /v1/supabase/tasks[/idempotent]`, `POST /v1/work` against a node with production credentials,
  `POST /v1/admin/queue/clean`, `POST /v1/hook/secret`, `POST /v1/macros/{id}/run`.
- Any DDL (`CREATE/DROP/ALTER`) on the production project.

Local-only (safe, no production contact):

- The §5 node on `127.0.0.1:18787` with a throwaway `-data` dir, `DIRECTWORK_SUPABASE_EXECUTION_ONLY=1`, and all
  credential env/files unset.
- `POST /v1/work`, duplicate submit, 409 conflict, `/v1/work/{id}` state, `/v1/script` ingress + follow + log,
  cancel/retry on the local node.
- Unit tests listed in §5.
- A fake Supabase server (httptest) for the client protocol; the existing `internal/supabasetransport` tests already
  do this.

Verification of "no production write": run with no Supabase token in the environment and assert the consumer logs
`initial_credential_error`; inspect the node log for absence of `SQL HTTP_BEGIN` / `step_batch` lines.

---

## 7. Endpoint and RPC inventory

Legend for "Test-safe": **R** = read-only, safe if authorized; **L** = mutating but safe on a throwaway local node;
**P** = mutates production, never in tests; **A** = needs a credential and is not safe without owner approval.

### 7.1 Local node `:8787` (no auth unless noted)

| Surface | Method / path | Auth | Request | Response | Test-safe |
|---|---|---|---|---|---|
| Node status | `GET /v1/node/status` | none | - | runtime status, build, peers, `online` | R |
| Peers | `GET /v1/nodes` | none | - | `{local,peers}` | R |
| Runtime identity | `GET /v1/runtime/identity` | none | - | identity JSON | R |
| Control center | `GET /v1/control-center/{overview,nodes,jobs,issues}` | none | - | projections | R |
| Work identity/timeline/evidence | `GET /v1/control-center/work/{id}/{identity,timeline,evidence}` | none | - | projections | R |
| Supervisor | `GET /v1/supervisor/status` | none | - | status | R |
| Capabilities | `GET /v1/local/capabilities` | none | - | allow-list | R |
| Local exec | `POST /v1/local/exec` | none | `{capability_id,project,idempotency_key,args}` | `DIRECTWORK_LOCAL_EXEC_ACCEPTED_V2` | L |
| Lark local exec | `POST /v1/lark/actions/local-exec` | Bearer token | capability payload | same | A |
| Lark callback | `POST /v1/lark/callback` | none | callback | ok | L |
| Local jobs | `GET /v1/local/jobs`, `GET .../{job_id}` | none | - | Work records | R |
| Local job logs | `GET .../{job_id}/{stdout,stderr}` | none | - | bounded text | R |
| Local job receipt/evidence | `GET .../{job_id}/{receipt,evidence}` | none | - | `DIRECTWORK_EXEC_RECEIPT_V5` / evidence | R |
| Cancel local job | `POST /v1/local/jobs/{job_id}/cancel` | none | - | ok | L |
| Harness projects/nodes/resources | `GET /v1/harness/{projects,projects/{id},projects/{id}/context,nodes,nodes/{id},resources}` | none | - | registry projections | R |
| Scheduler | `POST /v1/harness/scheduler/{decide,dispatch}` | none | decision request | decision / dispatch | L |
| Harness actions | `GET /v1/harness/actions`, `POST /v1/action/submit` | none | action payload | discovery / dispatch | L |
| Runs | `GET /v1/runs/{id}`, `.../events`, `.../artifacts`, `POST .../cancel` | none | - | run data | R / L |
| Queue clean | `POST /v1/admin/queue/clean` | none | clean request | receipt (GitHub Actions) | **P** |
| Secret hook | `POST /v1/hook/secret` | none | `{phrase,request_id,attempt?,...}` | `202` / `200` replay / `404` / `409` / `503` | L |
| **Script ingress** | `POST /v1/script` | none | headers + `.dw` body | `directwork.script.accepted.v2` | L |
| Script result | `GET /v1/script/{request_id}` | none | - | `directwork.script.result.v2` | R |
| Script log | `GET /v1/script/{request_id}/log` | none | - | text | R |
| ChatGPT log publish | `POST /v1/chatgpt/log/publish` | none | log payload | ok | L |
| Macros | `GET /v1/macros`, `GET /v1/macros/{id}` | none | - | registry | R |
| Macro run | `POST /v1/macros/{id}/run` | none | `directwork.macro-run.v1` | `202` / `200` replay | L |
| Work list | `GET /v1/work?limit=`, `GET /v1/work/latest`, `GET /v1/work/inspect` | none | - | `{works}` / Work | R |
| **Submit work** | `POST /v1/work` | none | `CreateWorkRequest` | `202` Work / `409` dispatch conflict | L |
| Work record | `GET /v1/work/{id}`, `.../inspect`, `.../events`, `.../audit`, `.../timeline` | none | - | Work / events / projections | R |
| Work logs | `GET /v1/work/{id}/{stdout,stderr}` | none | - | bounded text | R |
| Worklist | `GET|POST /v1/work/{id}/worklist` | none | worklist | worklist | R / L |
| Delivery progress | `GET|POST /v1/work/{id}/delivery-website` | none | progress | progress | R / L |
| Cancel/retry | `POST /v1/work/{id}/{cancel,retry}` | none | - | `{ok}` / `400` | L |
| Quality review | `POST /v1/work/{id}/quality/review` | none | review | binding / rework | L |
| Artifacts | `GET /v1/work/{id}/artifacts`, `GET .../artifact?path=` | none | - | list / file | R |
| Delivery sites | `GET /v1/delivery-sites`, `GET /v1/delivery-website[...]` | none | - | projections | R |
| Delivery publications | `GET /v1/delivery-website/publication-{file,snapshot,snapshot-file,diff,verify}` | none | - | files / diffs | R |
| Delivery backfill/publish | `POST /v1/delivery-website/{backfill,backfill/review,backfill/publish,publish}` | none | payload | mutation | L (production repo effects: A) |

Routes: `internal/api/server.go:77-172`; node extras `cmd/directwork-node/node_http_handler.go:16-47`.

### 7.2 Local node extras

| Surface | Method / path | Auth | Request | Response | Test-safe |
|---|---|---|---|---|---|
| Transport status | `GET /v1/transport/status` | none | - | status | R |
| Supabase slots | `GET /v1/supabase/slots` | none | - | `{version,slots:SlotsStatus}` | R |
| Supabase publish | `POST /v1/supabase/tasks` | none locally; writes with PAT | `{node,dw_text}` | receipt | **P** |
| Supabase bound publish | `POST /v1/supabase/tasks/idempotent` | loopback only; writes with PAT | `{request_id,node,dw_text}` | `201` / `200` replay / `409` / `502` | **P** |
| Supabase bound observe | `GET /v1/supabase/tasks/idempotent?request_id&node&payload_sha256` | loopback only | - | observation | A (read-only, production) |
| Drive-secret / desktop / peer / rescue routes | various | none / LAN | various | various | L only |

Evidence: `cmd/directwork-node/supabase_slots.go:12-25`, `supabase_publish.go:18-50`.

### 7.3 Control plane `:3081` (LAN-only, no auth)

| Surface | Method / path | Request | Response | Test-safe |
|---|---|---|---|---|
| Authority status | `GET /v1/status` | - | status | R (local) |
| Console snapshot | `GET /v1/console/snapshot` | - | `DIRECTWORK_HARNESS_CONTROL_SNAPSHOT_V4` | R |
| Harness actions | `GET /v1/harness/actions?plane=` | - | discovery | R |
| Sessions | `GET /v1/harness/sessions[...]` | - | directory | R |
| A2A verbs | `POST /v1/harness/sessions/{id}/{submit,replies,reply,completion,complete}` | message | A2A response | L |
| Upgrade status | `GET /v1/upgrade/status` | - | status | R |
| Signed control actions | `POST /v1/hook/secret`, `/v1/drive-secret/fifo/retry`, `/v1/action/submit`, work-plan | payload | action | L |
| UI | `GET /ui`, `/ui/fabric[...]` | - | HTML | R |
| Everything else | proxied to `:8787` | - | - | depends on target |

Evidence: `cmd/directwork-node/control_proxy.go:25-64`.

### 7.4 Supabase RPCs / relations

| Object | Kind / verb | Auth | Request | Response | Test-safe |
|---|---|---|---|---|---|
| `directwork_task_publish(text,text)` | RPC | service_role | node, dw_text ≤1 MiB | `DIRECTWORK_TASK_PUBLISH_V1` JSON | **P** |
| `directwork_task_claim(text)` | RPC | service_role | node | `setof directwork_tasks` | **P** |
| `directwork_task_claim_batch(text,int)` | RPC | service_role | node, limit ≤4 | `setof directwork_tasks` | **P** |
| `directwork_task_step(uuid,text,text,text,text,jsonb,text,jsonb)` | RPC | service_role | request, node, status, checkpoint, message, progress, job, result | boolean applied | **P** |
| `directwork_task_step_batch(jsonb)` | RPC | service_role | JSON array of steps | `table(request_id uuid, applied boolean)` | **P** |
| `directwork_tasks` | table | service_role; scoped JWT for bound rows | SELECT / INSERT | task rows | GET = A; INSERT = **P** |
| `directwork_task_events` | table | service_role; history reader SELECT | - | event rows | SELECT = A; write via step only |
| `directwork_task_receipts` | view | dispatcher JWT | - | bounded receipt | A (read-only) |
| `directwork_screenshots` | table | service_role | UPSERT `(node,slot)` | PNG ring | **P** |
| `directwork_auth_private.worker_poll_pulse` | table | service_role | UPSERT node | heartbeat row | **P** (only via claim RPC) |
| `directwork_auth_private.dispatch_roster` | table | auth issuer / readiness policy | - | scope rows | A |
| `directwork_auth_private.session_scopes` | table | auth admin | - | scope rows | A |
| `directwork_task_status/events/output/diagnostic` | RPC (documented, definition not in repo SQL) | service_role / authorized | request id | JSON | A (read-only); `NOT_TESTED` |

Evidence: `supabase/migrations/20260920080000...sql:4-146`, `20261003043000...sql:40-76`,
`20261012080000...sql`, `20261012090000...sql:15-75`, `worker_poll_pulse.sql:12-100`,
`docs/rd/native-scoped-data-auth/*.sql`.

### 7.5 External Supabase HTTP

| Surface | Method / URL | Auth | Request | Response | Test-safe |
|---|---|---|---|---|---|
| Project discovery | `GET https://api.supabase.com/v1/projects` | account PAT | - | project list | A (read-only) |
| Management SQL | `POST https://api.supabase.com/v1/projects/{ref}/database/query` | account PAT | `{query}` | rows / error | **P** unless the SQL is a reviewed SELECT |
| PostgREST tasks | `GET|POST https://{ref}.supabase.co/rest/v1/directwork_tasks` | scoped JWT + publishable key | RLS-filtered | rows | GET = A; POST = **P** |
| PostgREST history | `GET https://{ref}.supabase.co/rest/v1/directwork_task_events` | history JWT | filters | event projection | A (read-only) |

Evidence: `consumer.go:664-705`; `postgrest_dispatch.go:20-160`; `postgrest_history.go:77`.

---

## 8. Verification matrix

| # | Claim | Evidence | Tag |
|---|---|---|---|
| 1 | DirectWork builds on this phone | `go build` exit 0, 3.8 s | PASS (local) |
| 2 | Node runs offline without Supabase credential | `/tmp/dw-audit-node.log`; `/v1/node/status` `online:true` | PASS (local) |
| 3 | `POST /v1/work` executes and reaches `succeeded` | local run: `dw-20261211T065736-ac3ba1547320e7a2` | PASS (local) |
| 4 | Same `dispatch_id` + same payload returns the same `work_id` | local replay returned the same id | PASS (local) |
| 5 | Same `dispatch_id` + different payload → `409` | local curl returned `409` | PASS (local) |
| 6 | `POST /v1/script` accepts `.dw` with the two headers and is followable | request `36129b73-...`: `accepted.v2`, then `SUCCEEDED/terminal` | PASS (local) |
| 7 | Script replay idempotency | code `events_admin.go:41-66` | PASS (static) |
| 8 | Supabase claim is atomic (`FOR UPDATE SKIP LOCKED`) | `worker_poll_pulse.sql:14,63` | PASS (static) |
| 9 | Heartbeat is one row per node | `worker_poll_pulse.sql:30-61` | PASS (static) |
| 10 | No formal lease/renew | no renew RPC; `updated_at` only | FAIL |
| 11 | No registration/auth handshake on `:8787` | `server.go:77-180` | PASS (static) |
| 12 | DB node allow-list blocks arbitrary DSH node keys | `worker_poll_pulse.sql:12` | PASS (static); DSH fit PARTIAL |
| 13 | No retry RPC for Supabase tasks | grep: only reclaim/reap; connector skill §5 | PASS (static) |
| 14 | Report rows have no project dimension | `20260920080000...sql:4-34`; dispatch-validation doc | PASS (static) |
| 15 | Deleting tasks cascades events and breaks receipts | `...sql:25`; `directwork_task_receipts.sql` | PASS (static) |
| 16 | 5-slot ring pattern exists (screenshots) | `...sql:130-146` | PASS (static) |
| 17 | 5-reports-per-agent/project retention in production | no implementation | NOT_TESTED / PARTIAL (design) |
| 18 | Real cross-node claim from this phone | never contacted production | NOT_TESTED |
| 19 | Production schema matches the SQL snapshots | not queried | NOT_TESTED |
| 20 | Multi-phone / 9-node acceptance | not attempted | NOT_TESTED |

---

## 9. Open questions for the Lead / user

1. **Node key**: may DSH claim as `DEBIAN` (shared with the real Debian worker), or will the user approve extending
   the DB allow-list? This is a blocker for real dispatch and is a production change.
2. **Credentials**: should the plugin only talk to a loopback `directwork-node` (recommended), or may it hold the
   account PAT? The latter is a production-wide capability and needs explicit user consent.
3. **Retention**: is the local 5-report ring acceptable, or does the user want the additive Supabase ring table?
   The latter needs a DDL approval and a reviewed, reversible migration.
4. **Lease**: DSH needs a real renewable lease for "never double-run". DirectWork has none; the plugin must add one
   (local store or new table) rather than relying on the 15-min stale window.
5. **Project identity**: the queue has no project column; the plugin must carry `(agent, project)` itself.

---

## 10. Commands executed (reproducible)

```bash
cd /root/workspace/DirectWork
go version                                             # go1.24.6 linux/arm64
go build -o /tmp/dw-node-audit ./cmd/directwork-node     # exit 0
go test ./internal/supabasetransport -count=1            # ok
go test ./internal/store ./cmd/directwork-node -count=1  # ok

mkdir -p /tmp/dw-audit-data
/tmp/dw-node-audit -listen 127.0.0.1:18787 -workers 1 -data /tmp/dw-audit-data
curl -s http://127.0.0.1:18787/v1/node/status

# dispatch_id idempotency on a throwaway node
curl -s -X POST -H 'Content-Type: application/json' \
  -d '{"dispatch_id":"r01b-audit-1","command":"echo dw-audit","cwd":"/tmp","timeout_sec":30}' \
  http://127.0.0.1:18788/v1/work

# worker protocol on a throwaway node
printf 'RUNTIME\n    status\n' > /tmp/dw-audit-script.dw
curl -s -X POST -H 'Content-Type: text/plain; charset=utf-8' \
  -H "X-DirectWork-Request-ID: $RID" -H 'X-DirectWork-Node: DEBIAN' \
  --data-binary @/tmp/dw-audit-script.dw http://127.0.0.1:18789/v1/script
curl -s "http://127.0.0.1:18789/v1/script/$RID"
curl -s "http://127.0.0.1:18789/v1/script/$RID/log"
```

No production endpoint was contacted in this audit.
