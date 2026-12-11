# Status

Updated: 2026-12-11 (Asia/Taipei)

## Priority (changed by the user)

The highest priority is no longer polishing every plugin feature. It is the
**real end-to-end loop DirectWork -> online DSH Go**:

1. DirectWork recognises the online DSH Go device.
2. A natural-language task is submitted remotely.
3. DSH Go claims it automatically.
4. It opens a conversation and runs it with an existing free model.
5. No manual tap or typing on the phone.
6. The result is written back automatically.
7. The next task is claimed automatically.

Phase 1 only has to work while DSH Go is online; offline wake-up and Android
background limits are deferred. Accept on ONE phone first, then roll out to the
other phones. Reuse existing plugins and the DirectWork protocol; do not build a
second dispatch platform.

## Where we are

R&D continues with six agents in parallel on the same worktrees
(`../dsh-directwork-wt/`), but the round work is now E2E-first:

| Agent | Branch | E2E-first deliverable |
|---|---|---|
| agent-a | `rd/a-native` | programmatic conversation + free model + drive to idle, no user input |
| agent-b | `rd/b-directwork` | real queue access path (credentials reality, claim/complete) |
| agent-c | `rd/c-session` | dispatch -> claim -> session -> run -> report -> next |
| agent-d | `rd/d-android` | online state, heartbeat, per-phone node identity |
| agent-e | `rd/e-longtask` | checkpoint, no double-run, auto continuation |
| agent-f | `rd/f-product` | E2E harness, installable package, push to `liuxb99/dsh-go` |

Baseline docs remain in `docs/CHARTER.md`, `docs/ROUNDS.md`,
`docs/INTEGRATION-CONTRACT.md` and `docs/baseline/`.

## Known blocker

No DirectWork Supabase credential exists on this phone so far (checked env,
shell history, workspace configs, `/sdcard`, DSH credentials). Agent B is
determining the shortest authorised path (enrollment/relay/local node) without
copying secrets into the repository. Until then the loop is accepted on the real
local DirectWork node protocol, and the Supabase leg is marked BLOCKED with the
exact missing condition.

## Evidence rules

Every claim is tagged PASS / PARTIAL / FAIL / NOT_TESTED with the exact command,
output or file that proves it. Simulated tests never count as Android acceptance.
A blocked item names the missing condition. No invented phone results.
