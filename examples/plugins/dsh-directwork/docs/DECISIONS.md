# Lead decisions (R02)

Based on R01 audits A–F. These are binding for implementation unless a new
audit disproves them. Each decision names what it costs and what stays open.

## D1. DirectWork is the execution substrate; the plugin owns dispatch semantics

- The plugin wraps a **loopback `directwork-node`** on the same phone and talks
  to it over `127.0.0.1:8787`. It does not reimplement the Go queue.
- The plugin owns: task identity `(agent, project, round)`, idempotency by
  `dispatch_id`, lease renewal, checkpointing, retention, and session/team
  orchestration.
- Evidence: `docs/baseline/DIRECTWORK-AUDIT.md` §6; R01-B §3.

## D2. Credentials never live in the plugin

- The plugin holds no Supabase PAT. The local `directwork-node` keeps the
  credential, exactly as the Debian worker does today.
- The plugin's local HTTP surface is bound to loopback only and uses a random
  per-install token for requests it sends to the node.
- Rationale: the PAT has account-level arbitrary-SQL authority
  (R01-B §1.3). This also satisfies "do not affect the existing service".

## D3. Node key

- For this single phone, claim as the existing `DEBIAN` node key.
- Nine distinct phones would need the DB allow-list extended and more slots
  (`worker_poll_pulse.sql:12,46`). That is a **production schema change** and is
  NOT applied. It is documented as a proposal only; multi-phone acceptance stays
  PARTIAL/NOT_TESTED until the user approves it.

## D4. Lease and no-double-run

- DirectWork has **no renewable lease** (R01-B §2.4). The plugin implements a
  durable lease in its own store: `leaseId`, `expiresAt`, heartbeat renewal,
  and a monotonically increasing `attempt` per task.
- A second claimant for the same `(dispatchId, attempt)` is a no-op. A stale
  attempt can never write a result (compare-and-set on `attempt`).
- DirectWork's 60 s orphan republish / 15 min stale window is a backstop, not
  the lease.

## D5. Retention

- Heartbeat: DirectWork already keeps **one row per node** (UPSERT every 15 s).
  Reuse it; do not add rows. PASS by design.
- Work reports: keep a **local 5-slot ring per (agent, project)** in the plugin's
  durable store. No production DELETE/DDL.
- The literal Supabase-side 5-report cap needs an additive DSH-owned table with
  `PK(agent, project, slot 1..5)` UPSERT. A reviewed, reversible migration is
  prepared but **not applied**; requirement 7 is therefore PARTIAL for the
  Supabase side and PASS for the local side.

## D6. Project identity

- The queue has no project column. Every dispatch payload carries
  `{ projectId, agentId, roundId, attempt, baseSha, branch, worktree }` in the
  task metadata/description, and the plugin persists the mapping locally.
- A task without project metadata is rejected with a clear error, never
  guessed.

## D7. Model policy

- Only explicitly allowlisted free models (`subq-savant-1.4-free` on this host).
  No paid fallback; a missing free model blocks the project and reports it.
- Evidence: R01 baseline DSH audit §9.

## D8. Online model is outbound polling

- The engine listens on 127.0.0.1 only (R01-D). Inbound dispatch is impossible;
  the phone polls DirectWork and claims.
- The app must keep the engine alive: `keepEngineInBackground` enabled, battery
  optimization exemption, and the engine notification. These are app settings,
  not plugin code; the plugin can only detect and report them.
- Capacity: default 2 concurrent work slots (hard max 4), minus one while the
  user is actively using a conversation. Engine RSS is ~1.13 GB; do not promise
  more than the phone can hold.
- Screen-off/background intake remains NOT_TESTED until the phone's persisted
  "interrupted phone task" state is cleared by the user and a real dispatch is
  observed.

## D9. Production safety

- No writes to the production Supabase project, no changes to the DirectWork
  deployment, no merge to DirectWork main, without a new explicit user request.
- All integration tests run against a throwaway local node (`-data /tmp/...`,
  `DIRECTWORK_SUPABASE_EXECUTION_ONLY=1`).
