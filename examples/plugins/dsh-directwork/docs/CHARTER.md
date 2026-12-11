# Charter — dsh-directwork

## Mission

While DSH Go is online, it accepts natural-language work dispatched through
DirectWork, claims it atomically, opens (or resumes) its own conversation, starts
an Agent Teams group, runs the work with a free configured model, reports real
progress back to DirectWork, survives restarts, and never double-runs a task.

## Required outcomes (from the user)

1. ChatGPT / 小豆 / Codex / Hermes can dispatch natural-language tasks through
   DirectWork to an online DSH Go.
2. DSH Go auto-claims, auto-opens a conversation, auto-starts Agent Teams.
3. Multiple phones can work on different GitHub projects concurrently.
4. Free models keep the R&D going autonomously.
5. Progress, tests and GitHub results are reported back automatically.
6. Restart of phone or DSH Go recovers unfinished tasks.
7. Supabase heartbeat keeps only the latest row; max 5 work reports per agent
   and per project.
8. Existing DirectWork production service is not affected.
9. A shareable, installable plugin is delivered.

## Non-goals

- No new dispatch platform, no new auth design, no paid-model fallback.
- No changes to the existing DirectWork production deployment without explicit
  user confirmation.
- No Root requirement.

## Constraints in this environment

- One Android phone (this device). Multi-phone acceptance can be prepared and
  locally exercised, but real multi-device acceptance is NOT_TESTED unless
  another device is actually provided.
- No `adb` binary; phone control is only through the `mcp__phone__*` tools.
- DSH Go plugins are native packages under `$DSH_HOME/dsh-go/plugins/`,
  installed with `dsh plugin --profile web add <dir>`.
- Approval policy for this session: never ask. Destructive production actions
  (deploy, merge to DirectWork main, delete data) remain forbidden without an
  explicit later user request.

## Team (six agents + Lead)

| Agent | Responsibility | Branch / worktree |
|---|---|---|
| A | DSH Go native capabilities, plugin SDK, Session/Executor API | `rd/a-native` / `dsh-directwork-wt/agent-a` |
| B | DirectWork integration: Supabase, auth, queue, worker protocol, claim/lease | `rd/b-directwork` / `.../agent-b` |
| C | Auto conversation + Agent Teams + free model selection | `rd/c-session` / `.../agent-c` |
| D | Android online/background execution, heartbeat, capacity | `rd/d-android` / `.../agent-d` |
| E | Long-running autonomous R&D, checkpoint, continuation | `rd/e-longtask` / `.../agent-e` |
| F | Integration testing, packaging, productization | `rd/f-product` / `.../agent-f` |

## Evidence rules

Every claim is tagged PASS / PARTIAL / FAIL / NOT_TESTED with the command,
output or file that proves it. Simulated tests never count as Android
acceptance. If a capability is blocked by the environment, say so and name the
missing piece.
