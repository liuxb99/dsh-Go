# DirectWork Reuse Audit for dsh-project-goal

Date: 2026-12-11
Repository: `/root/workspace/DirectWork` (module `github.com/liuxb99/DirectWork`, Go 1.24, HEAD `ce878bb15`)
Auditor: directwork-auditor (DSH teammate)
Constraint: read-only audit; the only file written is this one.

Method: static reading of Go source, SQL contract snapshots and Chinese docs. Nothing was
built or executed (see §10 for the UNVERIFIED list and the reasons). Every claim below is
either cited to a path/line or explicitly marked **UNVERIFIED**.

---

## 0. Executive summary

DirectWork is two separable things:

1. **A per-machine durable work queue + slot executor** (Go, `:8787`), backed by a single
   atomic JSON snapshot. This is directly reusable over HTTP by a Node plugin:
   submit -> poll status/events -> read logs/artifacts/receipt -> cancel/retry.
2. **A cross-machine coordination layer** built on Supabase Postgres (`directwork_tasks`,
   `directwork_task_claim_batch`, `directwork_task_step_batch`) plus a LAN peer
   *observer*. Only the Supabase path actually hands the same task to exactly one of
   several machines. The LAN "cluster" does not route work at all.

What a DSH plugin can reuse **as-is**: durable admission, idempotent submit by
`dispatch_id`, queue/claim/slot execution, event timeline, cancel/retry, artifacts and
local-job receipts/evidence, and (with Supabase) cross-device claim with `FOR UPDATE SKIP
LOCKED`.

What needs a **thin adapter**: a round/task identity scheme mapped onto `dispatch_id` /
`request_id`, a polling state machine, project-ownership election, and error mapping.

What is **missing** for project-level ownership and per-round dedup: DirectWork has no
project lease across devices, no round concept, no API to append custom progress events or
to set success/failure from the caller, and no authentication between devices. Its only
cross-device lock is the Supabase claim, whose node keys are hard-limited to
`ODA/O87/UL7/MAC/DEBIAN` (5 names) with at most 4 slots per node.

Recommendation in brief: use DirectWork as the **execution substrate** (one node per phone)
and keep dsh-project-goal's **coordination semantics** (mainline owner per project,
per-round dedup, review gates) in the plugin, persisted in a small shared store (Supabase
table or a dedicated coordinator), rather than trying to express them in DirectWork.
Details in §8.

---

## 1. Running DirectWork locally, ports, and nine-phone topology

### 1.1 Build and run

Documented commands:

- `go build -o directwork-node.exe ./cmd/directwork-node` - `README.md:216`, `docs/OPERATIONS.zh-TW.md:21`
- `./directwork-node.exe -listen 127.0.0.1:8787 -workers 4 -data C:\ProgramData\DirectWork\node` - `README.md:217`
- Tests: `go test ./...` - `README.md:215`

The flags are declared in one line of `main` (`cmd/directwork-node/main.go:72`):

| Flag | Default | Meaning |
|---|---|---|
| `-listen` | `127.0.0.1:8787` | HTTP listen address |
| `-workers` | `4` | executor slots (`runtime.New` also floors <=0 to 4) - `internal/runtime/manager.go:32-35` |
| `-data` | `""` -> `os.TempDir()/directwork-node` | data directory |
| `-peers` | `""` | comma-separated peer node URLs (observability only) |
| `-harness-control-listen` | `""` | optional second plane (`:3081`) listen address |
| `-harness-control-upstream` | `""` | canonical runtime URL for that plane (required with the above) |
| `-service`, `-compact-store`, `-desktop-once`, `-upload`, ... | | Windows service / maintenance / one-shot modes |

Durable state is one file: `<data>/directwork.json` (`store.Open(filepath.Join(data,
"directwork.json"))` - `cmd/directwork-node/main.go:54`; snapshot format
`internal/store/store.go:27-36`).

### 1.2 The two ports are different planes

- **`:8787` = execution/completion authority.** The Go node, the durable store, the slots,
  the work API. `docs/README` line 179: "`:8787` = execution/completion authority";
  `docs/ARCHITECTURE.zh-TW.md:15` "預設監聽 `127.0.0.1:8787`".
- **`:3081` = storeless control/router/observability.** It is a reverse proxy in front of
  `:8787` plus a few signed-control routes (`cmd/directwork-node/control_proxy.go:25-64`).
  It binds `0.0.0.0:3081` and is **LAN-only** (loopback or RFC1918 peer address) -
  `cmd/directwork-node/control_plane_supervisor.go:11`,
  `cmd/directwork-node/control_proxy.go:23-24`.
  It is only started when `:8787` is the canonical runtime
  (`control_plane_supervisor.go:16-21`). In Windows service mode it starts automatically
  (`cmd/directwork-node/service_windows.go:46-47`); on Linux/Android it must be started
  explicitly with `-harness-control-listen 0.0.0.0:3081 -harness-control-upstream
  http://127.0.0.1:8787` (`main.go:72`; example `scripts/start-directwork-harness-3081.ps1:14`).
- `:3080` belongs to the DSH/Harness native execution plane, not to DirectWork; DirectWork
  only reports it (`internal/api/control_center.go:12`, `control_proxy.go:28`).

### 1.3 Can one phone host it for nine devices?

**No for execution; yes only as a submission front-end.** Evidence:

- A work item is executed by the process whose slot claimed it. `ClaimNext` reads only the
  local store (`internal/store/store.go:636-664`) and the worker loop is in that same
  process (`internal/runtime/manager.go:51-63`).
- `machine` is an affinity filter, not routing: a work item with `machine: "phone-7"` is
  skipped by every node except one whose hostname equals that value
  (`store.go:641-644`). Since other nodes do not share the store, such an item simply stays
  `pending` forever unless phone-7 is the host.
- The LAN cluster controller only does `GET <peer>/v1/node/status` every 5s and projects
  the Control Center (`internal/cluster/cluster.go:24-28`; `GET /v1/control-center/...`
  `internal/api/server.go:83-86`). There is **no remote submit, claim or cancel** in
  `internal/cluster`.
- The durable store has **no cross-process lock**: `persistLocked` uses an in-process mutex
  and `persistMu` plus atomic rename (`internal/store/store.go:212-259`). Two node
  processes sharing one data directory would silently lose updates (last writer wins).
  Do not share a `-data` directory.

**Supported topologies:**

| Topology | Mechanism | Executes on | Verdict |
|---|---|---|---|
| A. Nine independent nodes | one `directwork-node` per phone, `127.0.0.1:8787`, 4 workers | each phone, its own queue | works, but no shared queue |
| B. Nine nodes + one shared Supabase queue | each phone runs a node with `DIRECTWORK_SUPABASE_NODE_KEY=...`; consumer claims from `directwork_tasks` | each phone claims its own tasks | the only true multi-device queue (§5) |
| C. One phone hosts `:8787`, others submit over LAN | `-listen 0.0.0.0:8787 -workers N` | only the host phone | possible but centralizes execution and has no auth (§6) |
| D. One shared `-data` directory | n/a | n/a | **unsupported / unsafe** (no file lock) |

For nine phones the recommendation is **B**, falling back to **A** when there is no network.

---

## 2. Durable work API (`:8787`)

All routes are registered in `internal/api/server.go:77-172` (Go `ServeMux` patterns). The
only wrapper is `withHeaders`, which just sets `X-DirectWork: control-plane`
(`server.go:174-180`). **There is no auth middleware on the work API.**

### 2.1 Core work routes

| Method + path | Handler (evidence) | Behaviour |
|---|---|---|
| `POST /v1/work` | `createWork` - `server.go:131`, body `server.go:251-350` | durable admission; `202` + Work; `400` validation; `409` dispatch conflict |
| `GET /v1/work?limit=100` | `listWork` - `server.go:128`, `244-250` | `{"works":[...]}` newest-first, limit default 100 |
| `GET /v1/work/{id}` | `getWork` - `server.go:132`, `404-411` | full Work record or `404 {"error":"work not found"}` |
| `GET /v1/work/{id}/events` | `getEvents` - `server.go:134`, `412-414` | `{"events":[{seq,work_id,type,detail,created_at}]}` |
| `GET /v1/work/{id}/audit` | `getWorkAudit` - `server.go:135`, `internal/api/work_logs.go:33` | audit projection |
| `GET /v1/work/{id}/timeline` | `getWorkTimeline` - `server.go:136`, `internal/api/work_timeline.go:81` | merged timeline entries, `?tail=` bounded |
| `GET /v1/work/{id}/inspect` | `inspectWorkByID` - `server.go:133`, `internal/api/work_inspect.go:41` | `directwork.log-inspect.v1`: work + timeline summary |
| `GET /v1/work/inspect?case_id=` | `inspectLatestWork` - `server.go:130`, `work_inspect.go:50` | latest by case/machine/project |
| `GET /v1/work/latest?case_id=` | `getLatestWork` - `server.go:129`, `work_inspect.go:28` | latest Work or 404 |
| `GET /v1/work/{id}/stdout` / `stderr` | `server.go:137-138`, `work_logs.go:46-50` | bounded log text |
| `POST /v1/work/{id}/cancel` | `cancelWork` - `server.go:156`, `415-420` | `{"ok":true}` or `400` |
| `POST /v1/work/{id}/retry` | `retryWork` - `server.go:157`, `422-427` | `{"ok":true}` or `400` (admission rules §3.4) |
| `GET /v1/work/{id}/artifacts` | `listArtifacts` - `server.go:159`, `internal/api/artifacts.go:31` | scans artifact root |
| `GET /v1/work/{id}/artifact?path=rel` | `serveArtifact` - `server.go:160`, `artifacts.go:57` | serves one file under root; `403` on traversal |
| `GET/POST /v1/work/{id}/worklist` | `server.go:139-140` | project worklist read/replace (`internal/api/server.go:352-403`) |
| `POST /v1/work/{id}/quality/review` | `bindQualityReview` - `server.go:158`, `internal/api/quality.go:35` | binds a reviewer result; on non-PASS creates a rework Work |
| `GET /v1/nodes` | `nodes` - `server.go:82`, `215-221` | `{"local":{...},"peers":[...]}` |
| `GET /v1/node/status` | `nodeStatus` - `server.go:79`, `191-214` | runtime status + build info + peers + `online:true` |

### 2.2 Submit request

`model.CreateWorkRequest` - `internal/model/work.go:158-171` (the Work record is
`work.go:120-148`):

```json
{
  "dispatch_id": "dpg-projA-r03-impl-9f2c1a7b",
  "case_id": "PROJ-A",
  "execution_contract": "optional opaque tag",
  "revision": "r3",
  "project": "ProjA",
  "machine": "phone-03",
  "command": "node /root/dsh-project-goal/worker.mjs --task impl",
  "cwd": "/root/dsh-project-goal/rounds/r03",
  "workspace_root": "/root/dsh-project-goal/rounds/r03",
  "timeout_sec": 3600,
  "env": {"DSH_ROUND": "r3"},
  "quality": null,
  "worklist": null,
  "delivery_website_progress": null
}
```

Validation (`createWork`, `server.go:251-350`): `command` must be non-empty, single line,
no NUL (`internal/runtime/command_validation.go:13-23`); `cwd` must be non-empty and an
existing directory; `timeout_sec` defaults to 3600; worklist/progress and quality bindings
have their own validators.

Response is always `202` on success (including an idempotent replay), body is the full Work:

```json
{
  "work_id": "dw-20261211T060000-1a2b3c4d5e6f7a8b",
  "dispatch_id": "dpg-projA-r03-impl-9f2c1a7b",
  "project": "ProjA",
  "machine": "phone-03",
  "command": "node /root/dsh-project-goal/worker.mjs --task impl",
  "cwd": "/root/dsh-project-goal/rounds/r03",
  "timeout_sec": 3600,
  "status": "pending",
  "slot": 0,
  "pid": 0,
  "exit_code": 0,
  "created_at": "2026-12-11T06:00:00Z"
}
```

`work_id` is generated as `dw-<UTC timestamp>-<8 random hex bytes>`
(`internal/api/server.go:184-188`).

### 2.3 Idempotency, duplicates and conflicts

`POST /v1/work` with a non-empty `dispatch_id` goes through
`Store.CreateNativeDispatch` (`internal/store/store.go:344-398`):

- The request is canonicalized and hashed: `sha256(json.Marshal(req))` after applying the
  timeout default (`server.go:264-276`). Worklist defaults are applied *after* the digest,
  deliberately (`server.go:265-267`).
- Same `dispatch_id` + same digest -> the **same Work** is returned, no second Work
  (`store.go:358-368`). The HTTP status is still `202` (no `idempotent` flag on this route).
- Same `dispatch_id` + different digest -> `409` with
  `{"error":"dispatch_id is already bound to another or unverifiable request"}`
  (`store.go:327` `ErrNativeDispatchConflict`; `server.go:336-346`).
- A concurrent identical request waits on `nativePreparing[dispatch_id]` rather than
  creating a duplicate (`store.go:350-357`, `378-395`).
- A work with `dispatch_id` is not claimable until its first durable write is acknowledged
  (`nativePending`, `store.go:59-60`, `395-396`).
- Without `dispatch_id`, every POST creates a new Work (no dedup).

Other idempotent ingress paths use `request_id`:

- `POST /v1/macros/{id}/run`: same `request_id` -> `200 {"ok":true,"idempotent":true,...}`,
  otherwise `202` (`internal/api/macros.go:68-107`).
- `POST /v1/hook/secret`: same `request_id` (attempt <=1) -> `200` with the original Work
  (`internal/api/hooks.go:157-330`, especially `320-326`). With `attempt=N>1` the key
  becomes `request_id#attempt=N`, deliberately creating a new job for a retry
  (`hooks.go:409-433`).

### 2.4 Local command API (capability allow-list)

Separate from raw work, this is the safer integration surface for a plugin because the
caller cannot pass an arbitrary command:

| Method + path | Handler | Notes |
|---|---|---|
| `GET /v1/local/capabilities` | `localCapabilityList` - `internal/api/local_exec.go:171` | `DIRECTWORK_LOCAL_CAPABILITIES_V2` |
| `POST /v1/local/exec` | `localExec` - `local_exec.go:203` | capability id + args, `202`/`200`/`409` |
| `GET /v1/local/jobs?limit=` | `localJobs` - `local_exec.go:231` | `DIRECTWORK_UNIFIED_EXECUTION_V3` |
| `GET /v1/local/jobs/{job_id}` | `localJob` - `local_exec.go:252` | Work record |
| `POST /v1/local/jobs/{job_id}/cancel` | `local_jobCancel` - `local_exec.go:260` | |
| `GET .../stdout` / `stderr` | `local_exec.go:282-296` | bounded 8 MiB |
| `GET .../receipt` | `localJobReceipt` - `local_exec.go:298` | `DIRECTWORK_EXEC_RECEIPT_V5` |
| `GET .../evidence` | `localJobEvidence` - `internal/api/local_exec_evidence.go:205` | evidence view, `409` if not a canonical local job |

Request/response (`local_exec.go:20-26`, `203-229`):

```json
{"capability_id":"DIRECTWORK.PROJECT.STATUS","project":"DirectWork","idempotency_key":"round-r3-inspect","args":{}}
```

```json
{
  "schema": "DIRECTWORK_LOCAL_EXEC_ACCEPTED_V2",
  "reason": "created",
  "job_id": "dw-20261211T060100-...",
  "capability_id": "DIRECTWORK.PROJECT.STATUS",
  "status": "pending",
  "completion_status": "WAITING_EVIDENCE",
  "debug_checkpoint": "CP00-receive",
  "status_url": "/v1/local/jobs/dw-...",
  "stdout_url": "/v1/local/jobs/dw-.../stdout",
  "stderr_url": "/v1/local/jobs/dw-.../stderr",
  "receipt_url": "/v1/local/jobs/dw-.../receipt"
}
```

Status codes: `202` created; `200` idempotency replay; `409` project lock
(`findLocalConflict`, `local_exec.go:188-201`, enforced in `local_exec_create.go:298-330`);
`400` invalid capability/args/missing idempotency; `503` checkout or harness CLI missing.

The capability registry is a hard-coded allow-list in `localCapabilities()`
(`local_exec.go:57-170`), e.g. `DIRECTWORK.PROJECT.STATUS`, `.INSPECT`, `.FILE.READ/WRITE/
EDIT`, `.PROCESS.*`, `.HARNESS.STATUS`, `.SCRIPT.*`. `env` in the request is rejected
(`local_exec.go:208-211`); args are allow-listed per capability (`local_exec_create.go:
116-284`).

### 2.4 Secret-phrase hook

`POST /v1/hook/secret` (`internal/api/hooks.go:157`), request schema
`directwork.secret-command.v1` with `phrase`, `request_id`, optional `attempt`,
`capability_id`, `capability_args`, `mode`, `after_completion` (`hooks.go:34-47`).
The phrase resolves to a server-side template from `<data>/hooks.json` or built-ins
(`hooks.go:61-84`); the caller cannot supply `command`/`cwd`. Documented statuses:
`202` admitted, `200` idempotent replay, `404` phrase not registered, `409` cwd
unavailable, `503` registry unavailable (`docs/API.zh-TW.md:48-52`). Local-capability
phrases answer with `DIRECTWORK_SECRET_LOCAL_EXEC_V1` including `job_id`, `reason`,
`attempt`, `idempotency_key`, `status_url`, `receipt_url`, `evidence_url`,
`evidence_phrase` (`hooks.go:259-263`).

### 2.5 Macros

`GET /v1/macros`, `GET /v1/macros/{id}`, `POST /v1/macros/{id}/run`
(`server.go:125-127`; `internal/api/macros.go:60-107`). Registry is
`<data>/macros.json` (`macroRegistry`, `macros.go:17-31`). Run body:
`{"schema":"directwork.macro-run.v1","request_id":"...","inputs":{...}}`
(`macros.go:33-37`); inputs must be in the macro's `allowed_inputs`.

### 2.6 Node-level extra routes

Mounted around the API handler in `nodeHTTPHandler` (`cmd/directwork-node/
node_http_handler.go:16-47`):

- `GET /v1/transport/status`
- `GET /v1/drive-secret/wait/{request_id}`
- `POST /v1/peer/runtime-upgrade`
- `POST /v1/drive-secret/handoff/event`, `POST/GET /v1/drive-secret/work-plan...`
- `GET /v1/desktop/readiness`, `peer-readiness`, `machine-status`, `control-center`,
  `POST /v1/desktop/call`, `POST <desktopTransportBlockerPath>`
- `GET /v1/harness/tool-discovery`
- `GET /v1/supabase/slots` (`cmd/directwork-node/supabase_slots.go:12-25`)
- `POST /v1/supabase/tasks` and `POST/GET /v1/supabase/tasks/idempotent`
  (`cmd/directwork-node/supabase_publish.go:18-50`)
- rescue routes for plane 8787 (`withRescueRoutes(..., rescue.Plane8787)`,
  `main.go:54`; `internal/rescue/rescue.go:23`)

### 2.7 `:3081` routes

`runHarnessControlProxy` (`cmd/directwork-node/control_proxy.go:25-64`) serves:

| Route | Behaviour |
|---|---|
| `GET /v1/status` | authority status JSON (`control_proxy.go:27`) |
| `GET /v1/console/snapshot` | `DIRECTWORK_HARNESS_CONTROL_SNAPSHOT_V4` ownership snapshot (`:28`) |
| `GET /v1/harness/actions?plane=` | registry action discovery (`:30`) |
| `GET /v1/harness/sessions...` | session directory (`:32`) |
| `POST /v1/harness/sessions/{id}/{submit,replies,reply,completion,complete}` | A2A verbs (`:38-43`) |
| `GET /v1/upgrade/status` | upgrade status (`:45`) |
| `GET /ui`, `/ui/` | redirect to `/ui/fabric/` (`:47-53`) |
| `GET /ui/fabric...` | served locally by the control plane (`:60-63`) |
| `POST /v1/hook/secret`, `/v1/drive-secret/fifo/retry`, `/v1/action/submit`, work-plan | signed control actions (`:64` line region) |
| everything else | reverse-proxied to `:8787` (`mux.Handle("/",proxy)`) |

All of it is wrapped in `harnessLANOnly` (`control_proxy.go:24,64`).

---

## 3. Slots, executors, claim, lease, recovery

### 3.1 Local executor model

- `-workers N` starts N goroutines, each with a slot number 1..N
  (`internal/runtime/manager.go:36,51`; default 4 at `main.go:72`).
- Every 300 ms each slot calls `ClaimNext(machine, slot)` (`manager.go:56-59`).
- `ClaimNext` picks the **oldest** pending Work whose `machine` is empty, `"any"`, or equal
  to this node, sets `status=claimed`, `slot`, `claimed_at`, appends event `claimed`
  (`internal/store/store.go:636-664`).
- The slot then runs the command; `MarkRunning` sets `running`, `pid`, log paths,
  `started_at`, `heartbeat_at` (`store.go:666-682`).
- A per-slot watchdog enforces `timeout_sec + 5s` (or 65 s when unset) and marks the Work
  `failed` with detail `worker slot watchdog timeout`; the execution goroutine may be
  detached if it is stuck in an uncancellable call (`manager.go:62-85`).

### 3.2 There is no lease in the local store

- `Heartbeat(id)` updates `heartbeat_at` best-effort: it uses `TryLock` and returns
  `nil` if the store is busy; it does **not** persist (`store.go:684-700`, with the comment
  explaining why).
- Nothing reads `heartbeat_at` to reclaim work. Reclaiming is only done at **process
  startup**: `RecoverActiveAtStartup` turns every `claimed`/`running` Work into `failed`
  with an event `startup recovery: stale ... marked failed without killing an unverified
  reused PID` (`store.go:429-453`, called from `manager.go:37-43`).
- Therefore: within one process there is no split-brain; across a crash there is a
  restart-based recovery, not a time-based lease.

### 3.3 Retry admission

`Store.Retry` (`store.go:720-748`) only accepts a Work that is `failed` **and** has
`exit_code > 0`, `started_at`, `finished_at`, `finished_at >= started_at`. Otherwise:
`400 "work <id> cannot be retried: prior attempt has no confirmed failed exit"`. This is a
deliberate "do not re-run an uncertain attempt" rule. Retry resets to `pending` and clears
slot/pid/exit/claimed/started/finished/heartbeat and appends a `retry` event.

`POST /v1/work/{id}/retry` calls `runtime.Retry` -> `store.Retry` (`manager.go:188`).

### 3.4 Cancel

`POST /v1/work/{id}/cancel` -> `runtime.Cancel` (`manager.go:180-187`): cancels the
context (POSIX path `cancelPOSIX`), then `store.Cancel` -> `Finish(cancelled,-1,...)`
(`store.go:717-719`). `Finish` does not check the current state, so a terminal Work can be
relabelled `cancelled`; the event log preserves the history.

### 3.5 Supabase consumer: the real cross-node claim

`internal/supabasetransport/consumer.go`:

- 4 slots default, hard cap 4 (`:29`, `:67-69`). Each slot loops claim -> dispatch to local
  `:8787 /v1/script` -> follow the local job -> persist steps.
- Claim uses the DB RPC `directwork_task_claim_batch(node, limit)`
  (`consumer.go:385-393`; SQL contract `docs/rd/native-scoped-data-auth/
  worker_poll_pulse.sql:12-22, 38-70`):
  - `FOR UPDATE SKIP LOCKED` over `directwork_tasks WHERE status='published'` for this
    node (or unassigned rows except DEBIAN), oldest first, limit <= 4
    (`worker_poll_pulse.sql:15, 48`).
  - `UPDATE ... SET status='claimed', claimed_by=p_node, updated_at=now()` and an event row
    (`worker_poll_pulse.sql:16-18, 65-68`).
  - This row-level lock is what prevents two nodes from claiming the same task.
- Node keys are restricted to `ODA,O87,UL7,MAC,DEBIAN` in the DB function
  (`worker_poll_pulse.sql:12, 46`). The Go side accepts a broader DNS-like key
  (`consumer.go:720-728`) but the DB rejects anything else.
- Slots publish progress via `directwork_task_step_batch` / `directwork_task_step`
  (`consumer.go:599-660`).

### 3.6 Stale claims and orphan reaping (Supabase only)

| Window | Constant / source | Action |
|---|---|---|
| claimed row with `checkpoint IS NULL`, older than 60 s | `defaultClaimedOrphanAfter` - `consumer.go:31`, `352-368` | re-publish (`status='published'`, `claimed_by=null`), event `CLAIM_RECOVERED`; excludes request ids this process still owns (`claimOwnershipGuard`, `:345-360`) |
| claimed/running row with no progress for 15 min | `FollowStaleAfter` default - `consumer.go:66`; `reapStale` `:370-383` | mark task `failed` checkpoint `STALE` |
| running row from an older process generation | `reapGenerationOrphans` - `consumer.go:306-321` | mark `failed` checkpoint `ORPHANED` |
| accepted-but-never-started, 90 s | `defaultAcceptedOrphanAfter` - `consumer.go:30` | used by the follow/readiness path |

Clock source for all of these is the **database clock** (`now()`, `statement_timestamp()` in
the SQL). The node's local clock only feeds the process generation string
(`pid@UTC timestamp`, `consumer.go:68`) and logs.

### 3.7 Node registration

There is no registration handshake. A node becomes visible because:
- LAN: peers poll `GET /v1/node/status` (`cluster.go:26-28`).
- Supabase: the node writes rows with its `node` key; `worker_poll_pulse` records a
  poll heartbeat (`worker_poll_pulse.sql:49-57`).
- Harness registry: a static JSON registry lists `NodeProfile`s
  (`internal/harness/registry.go:75-86`, `GET /v1/harness/nodes`).

---

## 4. Reporting: status, events, receipt, evidence, artifacts

### 4.1 Status transitions

Model (`internal/model/work.go:7-15`; documented `docs/API.zh-TW.md:111-119`):

```
pending --claim--> claimed --start--> running --exit 0--> succeeded
                                              \--exit!=0--> failed
                                              \--timeout--> timed_out
                                              \--cancel---> cancelled
failed --retry(confirmed exit>0)--> pending
claimed|running --process restart--> failed (startup recovery)
```

Every transition appends an event (`accepted`, `claimed`, `running`,
`succeeded|failed|timed_out|cancelled`, `retry`, plus internal types such as
`local_lifecycle`, `file_evidence`, `script_step_started/finished`,
`secret_checkpoint_*`). Events carry a monotonic `seq` (`store.go:260-270`).

### 4.2 What a plugin can read

- `GET /v1/work/{id}` -> `status`, `slot`, `pid`, `exit_code`, `stdout_path`,
  `stderr_path`, `created_at`, `claimed_at`, `started_at`, `finished_at`,
  `heartbeat_at` (`model/work.go:120-148`).
- `GET /v1/work/{id}/events` -> full durable timeline.
- `GET /v1/work/{id}/stdout|stderr` -> bounded process output.
- `GET /v1/work/{id}/timeline|audit|inspect` -> merged views.
- `GET /v1/local/jobs/{id}/receipt` -> `DIRECTWORK_EXEC_RECEIPT_V5` with `terminal`,
  `completion_status`, `final_git_evidence`, `capability_evidence`, `events`,
  `script_steps`, `file_evidence` (`internal/api/local_exec.go:298-330`).
- `GET /v1/local/jobs/{id}/evidence` -> evidence view incl. stdout/stderr tails and pwsh
  evidence (`local_exec_evidence.go:190-215`).
- `GET /v1/work/{id}/artifacts` -> files under `workspace_root` (fallback `cwd`), with kind,
  size, SHA-256 and a URL (`artifacts.go:31, 44-52`).
- `GET /v1/work/{id}/artifact?path=<rel>` -> the file itself (`artifacts.go:57`).

### 4.3 What a plugin cannot do

There is **no HTTP endpoint** to:

- append a custom progress event,
- set a Work's status to succeeded/failed from outside the executor,
- upload an artifact blob (artifacts are discovered by scanning the workspace),
- register a callback/webhook for completion.

A plugin reports progress by (a) writing files into the Work's `cwd`/`workspace_root`
(they appear in `/artifacts`), (b) reading the event timeline, and (c) running a command
whose exit code becomes the outcome. Confirmed by the complete route table
(`server.go:77-172`) and by the fact that `AppendEvent`/`Finish` are only called
internally.

### 4.4 Completion is stronger for local capability jobs

`localFinalEvidence` (`internal/api/local_exec_completion.go:26-60`) only marks
`EVIDENCE_COMPLETE` when a `CP90-final` checkpoint was published and/or a canonical
Git-head/status evidence event exists. `receipt.complete` requires terminal status +
canonical evidence + capability evidence (`local_exec.go:317-320`). A raw `POST /v1/work`
job has no such receipt - only events and process logs.

Lifecycle checkpoints emitted by the runtime: `CP05-worker-claimed`,
`CP09-execution-plan`, `CP10-command-started`, `CP20-command-exit`, `CP90-final`
(`internal/runtime/manager.go:36,59,152`; `internal/runtime/local_lifecycle_test.go:
13-34`), plus `CP00-receive` on admission and supervisor checkpoints
(`internal/api/hooks.go:260`, `internal/api/local_supervisor.go:78`).

---

## 5. Multi-device safety

### 5.1 What prevents two devices claiming the same work

| Layer | Mechanism | Strength |
|---|---|---|
| Local queue | one process owns the store; in-process mutex around `ClaimNext` (`store.go:636-664`) | strong within one process |
| LAN cluster | none (observe-only) | no protection |
| Supabase queue | `FOR UPDATE SKIP LOCKED` + row status update in one RPC (`worker_poll_pulse.sql:15-18`) | strong across nodes |
| Google Drive mailbox | request/receipt files + nonce (`internal/chatgptmailbox`, README row "Nonce proof") | **UNVERIFIED** - not exercised, no network |

### 5.2 Lease expiry and split-brain

- Local queue: **no lease**. A crashed node only recovers on restart (`store.go:429-453`).
  A hung job is bounded by the slot watchdog (`manager.go:62-85`), which marks the Work
  failed but may leave the OS process running (documented in the code comment "Detach it:
  the slot itself must always remain reusable"). That is a real double-execution risk for
  non-idempotent commands.
- Supabase queue: 60 s claimed-orphan recovery, 15 min stale-fail, generation reconcile
  (§3.6). The hand-over is explicitly not atomic; the code comment at `consumer.go:258-261`
  says the 60 s orphan bound is part of the safety argument.
- Startup recovery marks *all* claimed/running work failed, even work that another
  process might still be executing - safe only because one process per data dir is assumed.

### 5.3 Clock assumptions

- Local store uses the node's wall clock for timestamps and ordering (`time.Now().UTC()`,
  `store.go:656-660`). No lease math depends on it.
- Supabase lease math uses the database clock (`now()`), so phone clock skew does not
  affect reclaim windows. Local clocks only affect the generation string and logs
  (`consumer.go:68`).
- `created_at` ordering determines claim order. If two phones create work with skewed
  clocks, ordering can be wrong; this only affects fairness, not correctness.

### 5.4 Authentication between devices

- `:8787` has **no authentication or authorization** on work submission, cancellation,
  retry or artifact reads. Only `POST /v1/lark/actions/local-exec` checks
  `Authorization: Bearer <token>` (`internal/api/lark_actions.go:25`, failing closed when
  unconfigured per `lark_actions_test.go:10-16`).
- `:3081` is restricted to loopback/RFC1918 by `harnessLANOnly`
  (`control_proxy.go:23-24`) - that is network-origin filtering, not authentication.
- LAN peer transport additionally rejects non-RFC1918 addresses
  (`internal/cluster/lan_transport.go:15-33`).
- Supabase routes: the bound publish/observe variants are loopback-only
  (`cmd/directwork-node/supabase_publish.go:26-28, 66-68`); Supabase itself authenticates
  with a resolved credential/JWT (`internal/gotoolcredential`).
- Practical consequence: binding `:8787` to `0.0.0.0` trusts every device on the LAN.

---

## 6. Reuse verdict

| Capability | Reuse as-is over HTTP? | Endpoint(s) | Notes / gap |
|---|---|---|---|
| Durable queue + slot execution | **Yes** | `POST /v1/work`, `GET /v1/work/{id}` | per node; 4 workers default, configurable |
| Idempotent submit | **Yes** | `dispatch_id` on `POST /v1/work` | exact-payload digest only; conflict = 409 |
| Lifecycle events | **Yes (read)** | `/v1/work/{id}/events`, `/timeline`, `/audit` | no write endpoint |
| Cancel / retry | **Yes** | `POST .../cancel`, `.../retry` | retry needs confirmed failed exit |
| Logs | **Yes** | `.../stdout`, `.../stderr` | |
| Artifacts | **Yes (read)** | `.../artifacts`, `.../artifact?path=` | no upload; scan of workspace files |
| Receipt / evidence | **Yes for local-capability jobs** | `/v1/local/jobs/{id}/receipt`, `/evidence` | raw `/v1/work` jobs have only events |
| Capability allow-list execution | **Yes** | `POST /v1/local/exec` | fixed registry; project lock |
| Secret phrase dispatch | **Yes** | `POST /v1/hook/secret` | server-side template registry |
| Macro dispatch | **Yes** | `GET/POST /v1/macros...` | registry file on the node |
| Fleet observation | **Yes** | `/v1/nodes`, `/v1/node/status`, `/v1/control-center/*` | projection only; busy count bug §7 |
| Cross-device claim | **Yes with Supabase** | `directwork_task_claim_batch` via consumer | node allow-list and 4 slots |
| Cross-device project ownership | **No** | - | needs adapter/extension |
| Per-round dedup | **No (semantic)** | - | only exact `dispatch_id`/`request_id` |
| Caller-reported progress/outcome | **No** | - | no event-append or finish API |
| Device authN/authZ | **No** | - | LAN trust only |

### Thin adapter needed

1. **Identity mapping**: `(project_id, round_id, task_id, payload_hash)` -> canonical
   `dispatch_id` (and `request_id` for hook/macro paths).
2. **State polling**: map DirectWork `status` + event types -> dsh-project-goal states.
3. **Receipt normalization**: for local jobs read `completion_status`; for generic work
   derive from `exit_code` + `finished_at`.
4. **Project ownership**: elect one mainline owner per project and hold it outside the
   per-node queue (DirectWork cannot do this across devices).
5. **Error policy**: 409 conflict, 400 invalid cwd, 404 unknown work, 5xx/connection
   retry with backoff, "uncertain attempt" -> never blind retry.

### Missing for project-level ownership and per-round dedup

- No cross-device lease for a *project* (the local `project_lock` in
  `local_exec_create.go:313-321` is per-process and only for mutating capabilities).
- No round/epoch field; `revision` is a free string used for worklist/quality, not a queue
  epoch (`model/work.go:126`, `model/worklist.go:22`).
- No semantic dedup (same logical task with a different payload hash is a new Work).
- No "mainline integrator" role in the registry: `ProjectProfile` has target nodes and
  knowledge authority but no owner/lease (`internal/harness/registry.go:13-28`).
- Supabase node keys are capped at 5 names and 4 slots/node
  (`worker_poll_pulse.sql:12,46`; `consumer.go:29,69`), so nine distinct phones cannot
  each be a first-class node without a schema change.
- No event-append or outcome-report API.

---

## 7. Risks

| # | Risk | Evidence | Severity |
|---|---|---|---|
| R1 | Unauthenticated `:8787` work API; anyone on LAN can submit/cancel/retry | `server.go:77-172` (no auth), `lark_actions.go:25` is the only token check | High |
| R2 | Two node processes on one data dir lose writes | `store.go:212-259` (no file lock) | High |
| R3 | No lease in local queue; crashed claimed work only recovered on restart | `store.go:429-453`, `684-700` | Medium |
| R4 | Watchdog timeout can leave the OS process running while the Work is marked failed -> possible double execution | `manager.go:62-85` | Medium |
| R5 | `busy_workers`/`queued_works` are never emitted: runtime status uses `busy`/`queued`, but the cluster probe and UI read `busy_workers`/`max_workers` | `manager.go:189` vs `cluster.go:28`, `control_center.go:20`, `dashboard.go:35` | Medium (observability wrong; fleet always looks idle) |
| R6 | Supabase node allow-list + 4 slots limits a nine-phone fleet | `worker_poll_pulse.sql:12,46`, `consumer.go:29,69` | High for the nine-phone goal |
| R7 | Supabase dependency: network + credential; no offline mode for the shared queue | `consumer.go:248-252`, `gotoolcredential` | Medium |
| R8 | Claim hand-over is not atomic (60 s orphan bound) | code comment `consumer.go:258-261` | Medium |
| R9 | `:3081` is a second surface to secure; LAN-only check is based on `RemoteAddr` | `control_proxy.go:23-24` | Medium |
| R9 | Artifact scanning can be expensive (walks the whole root, SHA-256 up to 512 MiB files) | `artifacts.go:34-52` | Low/Medium |
| R10 | No dir fsync after atomic rename -> possible loss of last snapshot on power loss | `store.go:245-252` | Medium |
| R11 | Repo has no nine-phone deployment; topology is inferred | grep of docs/scripts | Information |

---

## 8. Recommended adapter design for dsh-project-goal

### 8.1 Deployment

Run one `directwork-node` per phone:

```
directwork-node -listen 127.0.0.1:8787 -workers 4 -data /root/.directwork/node
```

Optionally expose the control plane on LAN:

```
directwork-node -listen 127.0.0.1:8787 -workers 4 -data /root/.directwork/node \
  -harness-control-listen 0.0.0.0:3081 -harness-control-upstream http://127.0.0.1:8787
```

For cross-device claims, configure the Supabase consumer (`directwork-node` starts it when
credentials are present; `cmd/directwork-node/main.go:54`). Until the DB node allow-list is
extended, phones can only claim as `DEBIAN` (or share one of the 5 keys), and only 4 slots
per node; plan capacity accordingly or extend the RPC.

### 8.2 Coordinator interface (TypeScript)

```ts
export type DwStatus = 'pending'|'claimed'|'running'|'succeeded'|'failed'|'timed_out'|'cancelled'

export interface RoundTaskRef {
  projectId: string
  roundId: string
  taskId: string
  payloadSha256: string
}

export interface RoundTask {
  dispatchId: string          // canonical dedup key, derived from RoundTaskRef
  workId?: string             // DirectWork durable id
  status: DwStatus | 'unknown'
  attempt: number
  exitCode?: number
  completionStatus?: string   // from receipt, local-capability jobs
  artifacts?: { relativePath: string; sha256?: string; kind?: string }[]
  evidence?: Record<string, unknown>
}

export interface DirectWorkCoordinator {
  submit(ref: RoundTaskRef, spec: { command: string; cwd: string; workspaceRoot?: string; timeoutSec?: number; env?: Record<string,string>; machine?: string }): Promise<RoundTask>
  get(workId: string): Promise<RoundTask>
  events(workId: string): Promise<{ seq: number; type: string; detail?: string; created_at: string }[]>
  wait(workId: string, opts?: { timeoutMs?: number; pollMs?: number; signal?: AbortSignal }): Promise<RoundTask>
  cancel(workId: string): Promise<void>
  retry(workId: string): Promise<void>          // only after a confirmed failed exit
  artifacts(workId: string): Promise<RoundTask['artifacts']>
  receipt(workId: string): Promise<Record<string, unknown> | null>
  nodeStatus(): Promise<Record<string, unknown>>
  acquireProjectMainline(projectId: string, owner: string, ttlMs: number): Promise<MainlineLease>
}
```

`MainlineLease` is **not** provided by DirectWork core; implement it in the adapter
(e.g., a Supabase row with `owner`, `epoch`, `expires_at`, or the harness resource lock if
all devices share one filesystem - they do not). Keep its key separate from DirectWork's
queue.

### 8.3 Canonical keys (per-round dedup)

```ts
const digest = sha256Hex(JSON.stringify({ projectId, roundId, taskId, payloadSha256 }))
const dispatchId = `dpg-${slug(projectId)}-r${roundId}-${slug(taskId)}-${digest.slice(0,12)}`
```

- Same logical task re-submitted -> same `dispatch_id` + same request digest -> DirectWork
  returns the original Work (`store.go:358-368`).
- Same key with changed payload -> `409` -> the adapter must **not** retry blindly; it
  should treat this as a programming error or mint a new round id.
- For the secret-hook path use `request_id = dispatchId` and `attempt = N` for an explicit
  operator retry (`hooks.go:409-433`).

### 8.4 State mapping

| DirectWork signal | dsh-project-goal state |
|---|---|
| Work created, `pending` | `queued` |
| `claimed` | `assigned` |
| `running` (PID set) | `executing` |
| event `CP90-final` / receipt `EVIDENCE_COMPLETE` | `reporting` |
| `succeeded` + receipt complete | `done` |
| `failed` with `exit_code > 0` | `failed_retryable` (retry allowed) |
| `failed` with watchdog/recovery detail, `timed_out` | `failed_uncertain` (never blind retry) |
| `cancelled` | `cancelled` |
| Supabase `STALE`/`ORPHANED` steps | `lost_claim` -> requeue via a new round attempt |

### 8.5 Failure handling

- Connection refused / 5xx: exponential backoff (1s, 2s, 4s ... cap 30s) with jitter; the
  submit is idempotent, so retrying with the same `dispatch_id` is safe.
- `409` on submit: fetch the existing Work by `dispatch_id` (`GET /v1/work?limit=` then
  filter, or keep a local map) and compare payload; never overwrite.
- `400 cwd must be an existing directory`: create the round workspace first.
- `404` on status: the Work is unknown to that node - the phone may have been wiped or the
  request hit another node; reconcile by `dispatch_id` on the owning node.
- `POST /retry` `400 cannot be retried`: do not resubmit the same `dispatch_id`; mint
  `...-a2` attempt key and submit as a new Work, preserving evidence links.
- Node restart: any `claimed`/`running` Work becomes `failed` (`store.go:429-453`);
  the adapter must detect this on reconnect and classify as `failed_uncertain`.
- Clock skew: never use local timestamps for ordering across phones; use event `seq` per
  Work and DB timestamps for Supabase.

### 8.6 Testing locally with a fake server

Two options:

1. **Real node, no Supabase**: build/run `directwork-node -listen 127.0.0.1:18787 -workers 1
   -data /tmp/dw-test` and point the adapter at it. Best fidelity for JSON shapes.
   (Not executed in this audit; see §10.)
2. **Fake server** for deterministic unit tests:

```ts
import http from 'node:http'
const works = new Map<string, any>()
const byDispatch = new Map<string, string>()
http.createServer((req, res) => {
  const url = new URL(req.url!, 'http://x')
  if (req.method === 'POST' && url.pathname === '/v1/work') {
    let body = ''; req.on('data', c => body += c); req.on('end', () => {
      const r = JSON.parse(body)
      if (r.dispatch_id && byDispatch.has(r.dispatch_id)) {
        res.writeHead(202, {'content-type':'application/json'})
        return res.end(JSON.stringify(works.get(byDispatch.get(r.dispatch_id))))
      }
      const id = 'dw-test-' + (works.size + 1)
      const w = { work_id: id, dispatch_id: r.dispatch_id, command: r.command, cwd: r.cwd,
        status: 'pending', exit_code: 0, created_at: new Date().toISOString() }
      works.set(id, w); if (r.dispatch_id) byDispatch.set(r.dispatch_id, id)
      res.writeHead(202, {'content-type':'application/json'}); res.end(JSON.stringify(w))
    })
    return
  }
  const m = url.pathname.match(/^\/v1\/work\/([^/]+)$/)
  if (req.method === 'GET' && m) {
    const w = works.get(m[1]); if (!w) { res.writeHead(404); return res.end('{"error":"work not found"}') }
    res.writeHead(200, {'content-type':'application/json'}); return res.end(JSON.stringify(w))
  }
  res.writeHead(404); res.end()
}).listen(18787)
```

Test matrix: duplicate submit returns same `work_id`; 409 on payload change; pending ->
running -> succeeded progression; cancel; retry rejection for uncertain failure;
artifact listing; timeout/watchdog; connection drop and resume; restart recovery marks
claimed work failed.

---

## 9. Recommendation

1. **Reuse DirectWork as the per-phone execution substrate** (`POST /v1/work`,
   status/events, artifacts, cancel) rather than rebuilding a queue. The existing
   `deepseek-harness-directwork-plugin` (`plugins/deepseek-harness-directwork-plugin/
   src/client.ts:89-97`) already wraps node status, secret dispatch, macros, work status/
   events/artifacts/cancel and is the natural starting point; add `submitWork`, `retryWork`,
   `workReceipt`, `localExec` and `supabaseSlots`.
2. **Do not try to express project ownership or round dedup in DirectWork.** Keep them in
   dsh-project-goal (a small coordinator table with `project_id`, `epoch`, `owner`,
   `expires_at`, and a `(project, round, task)` unique key). Use DirectWork only for
   execution and evidence.
3. **For nine phones, use the Supabase shared queue** if available; otherwise run nine
   independent nodes and coordinate only at the round level (each phone owns its tasks).
   Do not share a `-data` directory, and do not expect LAN peers to execute remote work.
4. **Do not expose `:8787` beyond loopback** unless the LAN is trusted; there is no auth.
5. **Treat completion conservatively**: `202` and `succeeded` are not the same; for
   local-capability jobs require `receipt.complete`, for generic work require terminal
   status + exit code + artifacts, and never auto-retry an uncertain attempt.
6. **Fix or work around R5** (busy worker projection) before relying on fleet status.

---

## 10. UNVERIFIED claims

| Claim | Reason |
|---|---|
| The repository builds and the node runs on this Android/proot environment | Read-only audit; `go build` writes caches/binaries and was not run. `go version go1.24.6 linux/arm64` was observed, but no build was executed. |
| The Supabase schema/RPCs exist in the live project as the SQL snapshots show | Only the SQL files under `docs/rd/native-scoped-data-auth/` were read; no network, no live database. |
| Google Drive mailbox transport behaviour (nonce, receipts) | No network; not exercised. |
| Nine-phone deployment works end-to-end | No such deployment exists in the repo; topology is inferred from code. |
| `directwork_task_step` accepts arbitrary node keys | Only the claim RPC was read in full; step RPC body was not fully audited. |
| `directwork_task_receipts` view semantics in production | Read the candidate SQL (`docs/rd/native-scoped-data-auth/directwork_task_receipts.sql`), not an applied schema. |
| Windows-service `:3081` behaviour | Code read (`service_windows.go:46-47`), not executed (Linux environment). |
| The exact behaviour of `POST /v1/script` and DW-script runners | Only the route and consumer usage were read; the full runner semantics were not audited. |
| `directwork_task_receipts` and Drive evidence for raw `/v1/work` jobs | Code shows no receipt for raw work; not tested at runtime. |
