# Fake DirectWork + adapter tests (R01-B)

Executable proof for `contracts/directwork-adapter.md`.

## Run

```sh
node --test tests/fake-directwork/adapter.test.mjs
```

No dependencies, no network, no credential. Node 24 (`--test`).

## Files

| File | Role |
|---|---|
| `fake-directwork-server.mjs` | In-memory DirectWork: Management API SQL endpoint (`/v1/projects/{ref}/database/query`) with `directwork_tasks`, `directwork_task_events`, `worker_poll_pulse`, plus the local work plane (`/v1/work`, `/v1/node/status`, `/v1/local/jobs/{id}/receipt`). SQL is pattern-matched, so a test fails if the adapter changes the statements DirectWork relies on. |
| `queue-client.mjs` | Node-side Supabase queue adapter: claim batch, publish/bound publish, step batch with receipt validation, 60 s orphan republish, 15 min stale reap, generation orphans, poll-pulse diagnostics. |
| `work-client.mjs` | Plugin-facing local work plane client (`:8787`): submit with `dispatch_id`, status, events, artifacts, cancel, retry, receipt, terminal wait, dispatch-id derivation and the DirectWork -> adapter state table. |
| `worker-registry.mjs` | `[dsh]` records: worker state machine, one heartbeat row per device, lease history, dispatch dedup history, bounded 5-round report ring per agent/project. |
| `policy.mjs` | `[dsh]` report policy: no conversation logs, bounded text, secret redaction. |
| `adapter.test.mjs` | 27 `node --test` cases. |

## Scope boundary

Per Lead decision D2 the plugin holds no Supabase PAT. `queue-client.mjs` is
therefore a **node-side protocol conformance double**: it proves the SQL and row
mapping against a fake database, but it is not loaded by the plugin and must
never receive a real credential. The plugin-facing path is
`work-client.mjs` (loopback :8787 only).

## What the fake does not prove

- A live Supabase project (no credential on this device) - NOT_TESTED.
- Real `directwork-node` process behaviour, real Postgres locking, real RLS -
  the fake models them, it is not them.
- Android execution, background behaviour, multi-phone fleet - other agents'
  real-device work.
