# dsh-directwork

DSH Go plugin that accepts natural-language work dispatched through DirectWork
while the phone is online, starts the work in its own conversation, and runs
Agent Teams autonomously.

## Status

Early R&D. See `docs/CHARTER.md` for scope, `docs/ROUNDS.md` for the round plan,
and `docs/baseline/` for the pre-existing audits this work builds on.

## Ground rules

- Reuse DirectWork (Supabase queue, auth, worker protocol); do not build a new
  dispatch platform.
- Reuse DSH native services (agents, agentTeams, worktrees, goals, schedule,
  storageDomain, dshGo) before writing new ones.
- Every agent works on its own branch/worktree; shared modules are merged by the
  Lead only.
- Evidence over claims: PASS / PARTIAL / FAIL / NOT_TESTED, with real commands
  and outputs. No simulated Android acceptance.
