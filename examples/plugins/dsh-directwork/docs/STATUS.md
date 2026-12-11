# Status

Updated: 2026-12-11 (Asia/Taipei)

## Where we are

Continuation of the dsh-directwork R&D line. The baseline charter, 40-round plan
and three read-only audits already exist in `docs/`:

- `docs/CHARTER.md` — mission, required outcomes, non-goals, evidence rules
- `docs/ROUNDS.md` — R01–R40 plan
- `docs/baseline/DSH-API-AUDIT.md` — DSH services, Session/Executor API, reuse matrix
- `docs/baseline/DIRECTWORK-AUDIT.md` — DirectWork queue, Supabase, claim/lease, risks
- `docs/baseline/PROJECT-GOAL-ARCHITECTURE.md` — target architecture draft

The six R&D worktrees already exist under `../dsh-directwork-wt/` on branches
`rd/a-native`, `rd/b-directwork`, `rd/c-session`, `rd/d-android`,
`rd/e-longtask`, `rd/f-product`.

## Active wave

R01–R05 audit wave, second team. One task per agent, all parallel:

| Agent | Branch | Round-1 deliverable |
|---|---|---|
| agent-a | `rd/a-native` | DSH Go plugin/Session/Executor audit + probe plugin |
| agent-b | `rd/b-directwork` | DirectWork Supabase adapter contract + credential reality check |
| agent-c | `rd/c-session` | Session orchestrator prototype (auto conversation, team, free model) |
| agent-d | `rd/d-android` | Foreground/background/lock-screen/network real-device evidence |
| agent-e | `rd/e-longtask` | Checkpoint / resume / continuation design + prototype |
| agent-f | `rd/f-product` | Test harness, packaging skeleton, 10-scenario acceptance matrix |

Each agent writes only inside its own worktree, commits on its own branch, and
ends with `docs/rounds/r01-<agent>-<topic>.md`. The Lead merges shared modules
and keeps DirectWork production untouched.

## Evidence rules

Every claim is tagged PASS / PARTIAL / FAIL / NOT_TESTED with the exact command,
output or file that proves it. Simulated tests never count as Android acceptance.
A blocked item names the missing condition. No invented phone results.
