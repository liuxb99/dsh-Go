# R01-E audit: long-running autonomous R&D and continuation

Status: audit complete, source-verified against the installed DSH 0.2.2-rc.1 tree.
Deliverable owner: Agent E (`rd/e-longtask`). Scope: the mechanisms needed for
multi-round autonomous R&D that keeps going without a human typing "continue".

Inputs read first: `docs/CHARTER.md`, `docs/baseline/DSH-API-AUDIT.md` §6–8,
`docs/baseline/PROJECT-GOAL-ARCHITECTURE.md`. Primary evidence below is the installed
package source at `/opt/dsh/node_modules/@deepseek-ai/...`, not the baseline audit;
where a baseline statement is reused it is cited as `DSH-API-AUDIT.md:line`.

## 0. Method and evidence tags

Tag legend (used on every claim):

| Tag | Meaning |
|---|---|
| **PASS** | A native DSH mechanism exists and satisfies this requirement; verified from installed source/README at the cited lines, or from a command run in this audit. |
| **PARTIAL** | A native mechanism exists but covers only part of the requirement; the rest is ours to build. |
| **FAIL** | No native mechanism; this must be built in `dsh-directwork`. |
| **NOT_TESTED** | Not exercised at runtime in this audit. Code/README evidence may exist, but no runtime result is claimed. |

"Native" = shipped by DSH 0.2.2-rc.1 and mounted by the current profile.
"Build" = belongs to `dsh-directwork` (or the DirectWork coordinator).

Runtime checks actually performed in this audit are listed in §8. Everything else
is source/README evidence. No goal round, schedule delivery, or Host restart was
executed at runtime; those rows carry **NOT_TESTED** where runtime behaviour matters.

Environment facts: DSH `0.2.2-rc.1` (`/opt/dsh/node_modules/@deepseek-ai/dsh/package.json`),
Android/proot Ubuntu 24.04, file policy `danger-full-access`, profile
`/root/.dsh/profiles/web`. Relevant native plugin rows are mounted as follows:

| Native piece | Mounted by | Evidence |
|---|---|---|
| goal, goal-round-driver, tool-goal, command-goal | `dsh-base` bundle | `@deepseek-ai/dsh-base/cordis.patch.yml:327-334, 444` |
| schedule | `dsh-web-app` bundle (this profile) | `@deepseek-ai/dsh-web-app/cordis.patch.yml:135-136` |
| session-checkpoint-policy, compaction-basic, llm-retry, storage-domain | `dsh-base` bundle | `dsh-base/cordis.patch.yml:420, 355, 99, 187-188` |
| subprocess (git runner) | `dsh-base` bundle | `dsh-base/cordis.patch.yml:234` |
| experimental-worktree | **not mounted in this profile** (only forge/tool-worktree bundles mount it) | `@deepseek-ai/dsh-experimental-forge-bundle/cordis.patch.yml:1-7`; no worktree row in `dsh-base`/`dsh-web-app` |

## 1. Goals and the goal-round driver

### 1.1 Native mechanism (PASS)

- **Goal service.** `ctx.goals` is `GoalService`; it injects `agents` and
  `sessionProjections` (`dsh-goal/lib/index.js:588`) and defaults to
  `maxGoalRounds = 256` (`:589`).
- **Goal state is event-sourced.** Every mutation appends a `goal/change` event to
  the Session log (`dsh-goal/lib/index.js:840-872`). The durable projection is
  rebuilt from that log; the *activation* flag is process-local and starts
  `disarmed` (`:782-789`).
- **Round counting is admission-based.** `roundsStarted` advances only when the
  goal-sourced user message is actually admitted to the session event stream
  (`dsh-goal/lib/index.js:278-279`). A queued-but-rejected reservation does not
  consume a round (`dsh-goal-round-driver/lib/index.js:289-356`,
  `dsh-goal-round-driver/README.md` "Reservation, then admission").
- **Round driver.** `dsh-goal-round-driver` injects `agents`, `goals`, `sessions`
  (`dsh-goal-round-driver/lib/index.js:26-30`). It queues at most one
  `<goal_round>` prompt when the agent is idle, the driver fiber is active, no
  competing prompt is queued, and the goal is `phase === "active"` and
  `activation === "armed"` (`:80-86, 108-110`). It waits for subagents to settle
  before the next round when the subagent service is loaded (`:130-134`).
- **Round prompt.** The prompt tells the model to continue in the same session,
  treat workspace/tool results/durable state as authoritative, make concrete
  progress, gather evidence before claiming completion, leave the goal active if
  work remains, and follow the goal-tool policy before reporting a blocker
  (`dsh-goal-round-driver/lib/index.js:11-18`).
- **Cap.** At `roundsStarted >= maxGoalRounds` the driver blocks the goal with the
  stable code `round-limit` (`:135-141`). `resume` after that requires raising
  `maxGoalRounds` first (`dsh-goal/lib/index.js:702`).

### 1.2 Limits and stop conditions (PASS, with one FAIL)

The driver stops or disarms on:

| Condition | Effect | Evidence |
|---|---|---|
| Goal complete / paused / blocked | no further rounds | `dsh-goal-round-driver/lib/index.js:80-82, 128-129` |
| Round cap reached | goal blocked, code `round-limit` | `:135-141` |
| Turn ends on max tokens | continuation disarmed | `:274-277` |
| Agent error (e.g. durability flush failure) | continuation disarmed | `:211-213` |
| Agent disposed / plugin unload | round cancelled, continuation disarmed, goal stays active | `:279-282, 357-377` |
| Queued round rejected at pre-step | goal blocked, code `prompt-rejected` | `:330-337` |
| `followup` queue failure | goal blocked, code `queue-failed` | `:163-173` |

Additional limits: one current goal per session (`create` rejects when a
non-complete goal exists, `dsh-goal/lib/index.js:644`); the driver is
**same-session only** (`dsh-goal-round-driver/README.md` summary); after session
resume/fork the goal is disarmed until an explicit `resume`
(`dsh-goal-round-driver/README.md` "After resume, fork, or unload";
`dsh-goal/lib/index.js:691-703`).

**FAIL (build):** there is no cross-session continuation. A goal lives in one
Session; when the project wants a fresh Session per round, the project scheduler
must create the next Session and the next goal. The native driver is the *inner*
loop only.

### 1.3 Creating a goal in a spawned session (PASS)

Order matters:

1. `const handle = await ctx.agents.create({...})` returns `{ agent, dispose }`
   (`dsh-agent-loop/lib/index.js:1835-1838`; `dsh-agent/lib/index.js:582-599`).
2. `ctx.goals.create(handle.agent, { objective, maxGoalRounds? })`
   (`dsh-goal/lib/index.js:640-653`). It arms the goal in-process (`:653`).
3. Do **not** call it from the agent `setup()` hook: the agent is not yet published
   to the registry, and `assertLive` rejects anything but the exact live instance
   (`dsh-goal/lib/index.js:772-774`; `DSH-API-AUDIT.md:368-374`).

Caveat: `agent/created` listeners set activation to `disarmed`
(`dsh-goal/lib/index.js:600-602`). Creating the goal after `agents.create()`
resolves works because that edge already fired; any later re-creation or resume
of the agent disarms again and needs `resume`.

### 1.4 How completion and blocked are decided (PASS native, FAIL for acceptance)

- The model calls `update_goal`. `complete` and `blocked` are accepted only from a
  direct human turn or the exact current goal round
  (`dsh-tool-goal/lib/index.js:72-80, 352-367`).
- `blocked` is rejected before the configured minimum of consecutive goal rounds
  (default 3) (`dsh-tool-goal/lib/index.js:114, 354`). The model-facing guidance
  says difficulty, uncertainty, or useful remaining work is not "blocked"
  (`:194-195`).
- A model-reported blocker is stored with code `model-reported`
  (`:355-358`). The driver's own blockers use `round-limit`, `queue-failed`,
  `prompt-rejected`.
- There is **no acceptance evaluator**: completion is the model's self-report
  against its own reading of the objective. The project's `acceptance: [string]`
  list (`PROJECT-GOAL-ARCHITECTURE.md:44`) is not known to DSH.

**FAIL (build):** an acceptance gate that independently checks each criterion
(tests, diff, PR state) before the round may mark the goal complete or the
project `maintenance`.

## 2. Schedule service

### 2.1 Durability and restart catch-up (PASS, with PARTIAL semantics)

- Schedule state is a `storageDomain` named `schedule`, version 2, with a single
  `tasks` table (`dsh-schedule/lib/index.js:1676-1681`).
- Each task record carries `record.scheduledAt`, the durable next occurrence.
  The Host timer is *derived* from the durable records after every drive
  (`:1246-1271`); the timer is `unref`'d (`:1270`).
- On Host start the service opens the domain, reads the tasks, constructs the
  runtime and calls `requestDrive()` (`:2142-2183`). Tasks therefore survive a
  process restart and re-arm without external help.
- Catch-up after downtime is deliberately coarse: a recurring task is resolved
  to its next occurrence near *now*, not by replaying missed history
  (`:1298`; the helpers at `:532, :570, :601` state they do not enumerate missed
  occurrences). Only the latest missed occurrence is delivered per task.
- Delivery floor: 60 s per task, or `newSessionIntervalSeconds` for `new`
  targets (`:1101, :1337`; defaults at `:1865, :2104`).

### 2.2 Target kinds (PASS)

`target` is `session` | `new_once` | `new` (`dsh-schedule/lib/index.js:1569-1583`):

- `session`: deliver into an existing Session.
- `new_once`: reserve one Session and reuse it; after the first delivery the
  target is rewritten to `session` (`:1423-1431`).
- `new`: a fresh Session per delivery; the Session id is reserved in the task
  before creation so a failed delivery retries the same Session
  (`:1469-1474`).
- Both creation kinds accept `create: { cwd?, agentPreset? }` (`:1565-1568`),
  and delivery creates the Session through `sessionController`
  (`:1501-1510`). This is the native "auto-open a conversation on a timer" path.

### 2.3 Delivery failures, duplicates, and re-arming after process death

- **Failure:** a failed delivery is logged and the task is retained; it is
  skipped until the next drive request. There is no internal retry loop
  (`dsh-schedule/lib/index.js:1325-1331`).
- **Crash window:** the message is enqueued and flushed *before* the task's new
  occurrence is committed (`:1310-1320`). A crash in between can duplicate one
  delivery. `recoverOutstandingExecution` reconstructs a still-queued delivery
  after restart (`:1350-1378`), which narrows but does not close the window.
- **No pre-delivery veto:** the only emitted event is `schedule/changed` after a
  commit (`:2534`); `schedule/resolve-agent` is a waterfall for target resolution
  (`:1498`). A plugin cannot cancel a delivery before it happens
  (`DSH-API-AUDIT.md:322-332`).
- **Re-arm:** two independent layers.
  - Native: the durable schedule task re-arms itself on Host start (above).
  - Build: the plugin's own authoritative `nextRunAt`/`backoff` must be reloaded
    from its `storageDomain` and its timer re-created during plugin init. The
    architecture deliberately keeps the plugin timer authoritative and treats
    Schedule as the restart/delivery clock and UI surface
    (`PROJECT-GOAL-ARCHITECTURE.md:105-114`; `DSH-API-AUDIT.md:329-332`).

**Verdict:** durable next occurrence **PASS**; restart catch-up **PASS** (latest
occurrence only); `new_once`/`new` **PASS**; at-most-once delivery **PARTIAL**
(native crash window); plugin-authoritative re-arm **PARTIAL** (native persistence
exists, the project-level reconciliation is ours); actual restart behaviour
**NOT_TESTED**.

## 3. Checkpoint / handoff

### 3.1 Native durability primitives (PASS)

- **Session log is durable.** `append` is best-effort; a resolved `flush` is the
  durability barrier (`dsh-session-persistence/README.md:12, 49`). One writer per
  Session is enforced (`:53`).
- **Semantic checkpoints.** `dsh-session-checkpoint-policy` flushes the Session
  before every model request, before top-level tool dispatch, and at each agent
  pre-step (`dsh-session-checkpoint-policy/lib/index.js:60-75`). A checkpoint
  failure is fail-closed: the model call or tool body is not dispatched
  (`:17-19, 55-56`).
- **Crash recovery on resume.** `ctx.agents.resume()` opens the persisted log,
  computes `interruptedTurnClosers` (synthetic tool-result errors, open step end,
  `turn/end {interrupted}`) and appends them as a normal batch
  (`dsh-agent-loop/lib/index.js:1996-1998`; `dsh-agent/lib/index.js:595-599`).
- **Key-value project state.** `ctx.storageDomain` provides `defineDomain`,
  `open(spec)`, and table `get/entries/put/update/delete` with writes serialized
  per domain and durable before resolution
  (`dsh-storage-domain/lib/index.js:61, 281-338, 414`). It is single-process:
  the JSON backend has no cross-process write locking
  (`dsh-storage-json/README.md:143`).

### 3.2 What a round must persist (FAIL native → build)

Native persistence stores *conversation history*, not *project progress*. A resumed
session can replay what was said, but nothing in DSH knows the project's acceptance
criteria, next tasks, blockers, branch, or lease. That record is the plugin's.

Required durable fields (from `PROJECT-GOAL-ARCHITECTURE.md:40-73`):

| Group | Fields | Why |
|---|---|---|
| Project | `goal`, `acceptance[]`, `boundaries`, `status`, `phase`, `nextRunAt`, `backoff`, `activeRoundId`, `modelPolicy` | decides whether/what to run |
| Progress | `summary`, `completed[]`, `nextTasks[]`, `blockers[]`, `lastMainSha`, `lastPr`, `branch`, `worktreePath`, `handoff` | the next round's prompt and the acceptance check |
| Round | `status`, `owner {deviceId, leaseId, leaseExpiresAt, heartbeatAt}`, `base {mainSha, branch, worktreePath}`, `sessionId`, `teamId`, `outcome {acceptanceMet, evidence[], nextTasks[]}`, `error`, `recoveryOf` | exactly-once execution and recovery |

Invariants that the store must enforce (not native): at most one non-terminal
round per project; a terminal round persists `progress.handoff` before
`activeRoundId` is cleared; backoff is cleared only by success or explicit resume
(`PROJECT-GOAL-ARCHITECTURE.md:93-103`).

Where: one `storageDomain` (e.g. `project_goal`) with a `projects` table and an
append-only `rounds` table, plus a `settings` global
(`PROJECT-GOAL-ARCHITECTURE.md:35-38`; `DSH-API-AUDIT.md:641-647`). Keep each
frequently-updated record small and close the domain from the plugin's own
`ctx.effect` (`DSH-API-AUDIT.md:402-403`).

**Verdict:** conversation durability **PASS**; checkpoint policy **PASS**; resume
crash repair **PASS**; project handoff schema **FAIL (build)**; multi-device
consistency **FAIL (build external coordinator)**.

## 4. Worktree and branch lifecycle for autonomous work

### 4.1 Native capability (PARTIAL: exists, not mounted here)

`ctx.worktrees` (`WorktreeService`, `dsh-experimental-worktree/lib/index.js:200`)
provides:

- `create(agent, { name?, from? }) -> { path, branch, baseCommit, repositoryRoot }`
  (`:253-262`); it enters the new checkout (`:358-363`).
- `restore(agent, { path, branch, baseCommit, repositoryRoot }) -> { path, branchRecreated }`
  (`:278-288`); it does **not** change the caller's cwd
  (`dsh-experimental-worktree/README.md:37`).
- Branch name is `request.name` or a generated `dsh-<uuid8>-<rand4>`
  (`lib/index.js:289-298`; `README.md:39`).
- Default pool is `<checkout>/.agents/worktrees/` (`README.md:39`).

Caveats:

- **create is not idempotent.** An existing branch throws
  (`lib/index.js:317-322`); an existing path throws (`:333`). I reproduced the
  branch collision with plain git: the second `git worktree add -b` on the same
  branch exited `255` with `fatal: a branch named 'dsh-audit-branch' already exists`
  (§8).
- **No cleanup API.** Leaving a worktree retains its files and branch; setup
  failures can retain partial artifacts (`README.md:83-87`;
  `lib/index.js:245-246, 364-366`). Removal and branch deletion belong to the
  user or another consumer. Manual cleanup works (§8: `git worktree remove --force`
  + `git branch -D`).
- **Not mounted in this profile.** The worktree plugin row exists only in the
  forge bundle or the tool-worktree bundle
  (`dsh-experimental-forge-bundle/cordis.patch.yml:1-7`); this profile's bundle
  list does not include either. So `ctx.worktrees` is unavailable here unless the
  deployment adds it. Plain git through `ctx.subprocess` is mounted
  (`dsh-base/cordis.patch.yml:234`) and always available.

### 4.2 Avoiding two rounds on one branch (FAIL native → build)

Nothing native maps a project round to a branch or locks it. The plugin must:

1. Derive the branch deterministically from the round identity, e.g.
   `dsh/project/<projectId>/r<seq>` (`PROJECT-GOAL-ARCHITECTURE.md:125`).
2. Keep `activeRoundId` as the in-process single-writer guard and the coordinator
   lease as the cross-device guard; both must agree before work starts
   (`PROJECT-GOAL-ARCHITECTURE.md:75-76`).
3. Before creating: read `round.base`. If the recorded path exists and the branch
   matches, reuse it; if the path is missing, `restore`; if the branch exists
   elsewhere, fail the round and report instead of creating a parallel checkout.
4. Own retention: remove worktrees and branches after merge/abandonment, or the
   phone's disk grows without bound (`DSH-API-AUDIT.md:627-628`).

**Verdict:** isolated checkout **PASS** (package); availability in this profile
**FAIL** (not mounted); idempotent round→branch mapping **FAIL (build)**; cleanup
**FAIL (build)**.

## 5. Retry and backoff on model failures, with no paid fallback

### 5.1 Native model-request retry (PASS)

- `dsh-llm-retry` is mounted (`dsh-base/cordis.patch.yml:99`). Defaults: normal
  mode, 5 retries for `EMPTY_RESPONSE`, `RATE_LIMIT`, `SERVER`, `TIMEOUT`,
  `TRANSPORT`, exponential 500 ms → 10 s with 10 % jitter
  (`dsh-llm-retry/README.md:50`). The policy comes from each provider adapter
  profile (`README.md:12`).
- This deployment configures 6 retries, 10 s → 300 s, 20 % jitter for its
  providers (`/root/.dsh/profiles/web/cordis.patch.yml:13-19`, repeated at
  `:323-326`).
- Each scheduled retry appends durable `llm/retry` then `llm/retry-started`
  events before waiting; `Retry-After` replaces local backoff within bounds
  (`dsh-llm-retry/README.md:54`; `lib/index.js:168-182`).
- Two limits matter for autonomy: every retry is another billed provider request
  (`README.md:12`; `DSH-API-AUDIT.md:637`), and `ctx.llm.stream()` called directly
  is single-attempt (`README.md:12`).

### 5.2 Durable occurrence backoff (FAIL native → build)

Transport retry dies with the process; a project round that fails must survive a
restart. The plugin needs its own durable backoff in `storageDomain`:
`nextRunAt` plus `backoff { attempt, until, reason, errorCode }`
(`PROJECT-GOAL-ARCHITECTURE.md:115-117`), exponential with jitter and a cap,
cleared only by a successful round or an explicit resume (invariant 7,
`PROJECT-GOAL-ARCHITECTURE.md:103`). On `AUTH`/permanent errors, block the project
and report instead of retrying (`:117`). Reuse `dsh-llm-retry` only for the model
request itself (`DSH-API-AUDIT.md:449-451`).

### 5.3 No paid fallback (FAIL native → build)

DSH has no notion of a "free" model: model metadata carries capability and
context facts, not pricing or a free flag (`dsh-llm/README.md:28`;
`DSH-API-AUDIT.md:696`). The default model service simply returns the configured
selection (`dsh-agent-default-model/README.md:50`). Therefore the plugin must:

- keep an explicit free-model allowlist in `modelPolicy.allow` and never select a
  model outside it (`PROJECT-GOAL-ARCHITECTURE.md:14`; `DSH-API-AUDIT.md:631-632`);
- on exhaustion of free models, block the project rather than fall back to a paid
  route;
- pin the model per session via agent options / `agent.model.select`
  (`DSH-API-AUDIT.md:668`).

**Verdict:** model-request retry **PASS**; durable occurrence backoff **FAIL
(build)**; no-paid-fallback guard **FAIL (build)**.

## 6. Acceptance-based stop and genuine blockers

### 6.1 Native stop semantics (PASS, but not acceptance-based)

The goal ends only when the model reports `complete`/`blocked`, a human pauses or
clears it, the round cap is hit, or the driver unloads (§1.2). `complete` is a
model self-report with no independent check (`dsh-tool-goal/lib/index.js:352-367`).
That is a usable *mechanism* but not an *acceptance* mechanism.

### 6.2 Acceptance gate (FAIL native → build)

The plugin owns `acceptance: [string]` and must evaluate it before a round may end
the project. Required behaviour:

- Each criterion maps to concrete evidence (test command + result, file/diff,
  GitHub PR state, reviewer verdict) recorded in `round.outcome.evidence`.
- `acceptanceMet` may be true only when every criterion has passing evidence.
  The architecture's invariant is explicit: `acceptanceMet` moves the project to
  `maintenance`, never increments a round cap
  (`PROJECT-GOAL-ARCHITECTURE.md:100`).
- If not met, the round writes `nextTasks` and the scheduler continues; a fixed
  round count must never be the stop condition
  (`PROJECT-GOAL-ARCHITECTURE.md:15-17`).

### 6.3 Genuine blocker vs looping (PARTIAL native, build for project level)

Native goal policy already distinguishes a blocker from difficulty: `blocked`
requires the same concrete condition across at least 3 consecutive goal rounds
(`dsh-tool-goal/lib/index.js:114, 194-195, 354`) and records a code/message pair
(`dsh-goal/lib/index.js:78-80`). The project layer must additionally:

- verify the blocker evidence itself (do not trust a single model claim; the tool
  path records only `model-reported`, `dsh-tool-goal/lib/index.js:355-358`);
- move the project to `blocked`, stop dispatching, and report to DirectWork with
  the concrete condition and what a human must decide
  (`PROJECT-GOAL-ARCHITECTURE.md:16-17, 80-85`);
- distinguish transient failures (backoff, §5.2) from a decision blocker
  (maintenance-like waiting, not silent retries).

**Verdict:** native model-declared stop **PASS**; acceptance gate **FAIL
(build)**; blocker threshold **PASS** (native 3-round rule); project-level
blocker reporting **FAIL (build)**.

## 7. Failure modes and recovery procedures

All four rows are **NOT_TESTED** at runtime here; the procedures are derived from
the source contracts above.

### 7.1 Context exhaustion

Native mitigation is **PASS**: `dsh-compaction` condenses older history on token
pressure or context overflow (`dsh-compaction/README.md:28, 32, 36, 78`) and
`dsh-compaction-basic` is mounted (`dsh-base/cordis.patch.yml:355`). Residual
risks:

- If a turn still ends on `max-tokens`, the goal driver **disarms** and no further
  round starts (`dsh-goal-round-driver/lib/index.js:274-277`). Recovery: inspect
  the last round's evidence, then call `ctx.goals.resume()` (programmatic resume
  is allowed; only the model is forbidden to resume a paused goal,
  `dsh-tool-goal/lib/index.js:345-350`) or start a new Session with a handoff
  prompt (§3.2).
- The 256-round default is a hard cap: the goal is blocked with `round-limit` and
  must be raised before resume (`dsh-goal/lib/index.js:589, 702`).
- Compaction itself is not an acceptance signal; a condensed session can still be
  wrong. The round's durable handoff, not the conversation, is the source of
  truth for the next round.

### 7.2 Session death (agent disposed, process killed)

Native primitives **PASS**: the log survives; `ctx.agents.resume({ resumeSessionId })`
reopens it, appends interrupted-turn closers, and republishes the agent
(`dsh-agent-loop/lib/index.js:1966-2033`; `dsh-agent/lib/index.js:595-599`).
Procedure:

1. On Host start, find non-terminal rounds whose owner heartbeat is stale.
2. If the old agent object is still live, dispose it first: the persistence
   backend allows only one writer per Session
   (`dsh-session-persistence/README.md:53`).
3. `ctx.agents.resume({ resumeSessionId: round.sessionId, ... })`.
4. The resumed goal is disarmed (`dsh-goal/lib/index.js:600-602`): read it and
   `resume` if active, or mark complete/blocked based on the stored handoff.
5. Mark the round `interrupted → running` as a recovery of the same round
   (`recoveryOf`), never a parallel round
   (`PROJECT-GOAL-ARCHITECTURE.md:88-90, 143-145`).

### 7.3 Phone reboot

What is native **PASS**: the Host process restarts, plugins re-init, storage
domains reopen, and Schedule reloads its durable tasks (`dsh-schedule/lib/index.js:2142-2183`).
What is *not* native **FAIL (build)**:

1. Boot reconciliation: mark in-flight rounds `interrupted`, never re-dispatch a
   non-terminal round (`PROJECT-GOAL-ARCHITECTURE.md:107-110`).
2. Re-arm the plugin's own timer from `nextRunAt` and rebuild the lease state; an
   expired lease may be reclaimed after the grace period
   (`PROJECT-GOAL-ARCHITECTURE.md:151-157`).
3. Re-arm goals: every Session start disarms continuation; an explicit
   `resume` (or a fresh goal round in a fresh Session) is required
   (`dsh-goal/lib/index.js:600-602, 691-703`).
4. Whether the dsh-go app actually relaunches the Host after reboot is the app's
   behaviour, not this plugin's; it is **NOT_TESTED** here.

Cross-process safety on one phone is fine with a single Host; the JSON storage
backend's last-completion-wins limitation only matters with multiple writers
(`dsh-storage-json/README.md:143`).

### 7.4 GitHub push failure

Native support is **FAIL**: `dsh-experimental-forge-github` reads pull requests and
checks through `gh`; it does not push commits
(`dsh-experimental-forge-github/README.md` summary), and forge is not mounted in
this profile. The safe procedure is plugin-owned:

1. Commit locally before any network step. I verified with git that a failed push
   leaves the local commit intact: `git push` to a missing remote exited `128`,
   and `HEAD` still pointed at `round-2 work` (§8).
2. Push with bounded exponential backoff (reuse the §5.2 durable backoff record,
   not the LLM retry policy). A timeout after dispatch is an *unknown outcome*:
   fetch/compare the remote ref before retrying, never blindly re-push.
3. On persistent failure keep the branch/worktree, mark the round `failed` with
   `error { code: "GITHUB_PUSH", message }`, report to DirectWork, and let the next
   round retry the push as its first task. Never mark a round succeeded if the
   acceptance criteria include remote state.
4. If forge is mounted, check `gh auth status` readiness first
   (`dsh-experimental-forge-github/README.md` "readiness probe"); auth failures
   are permanent → block and ask the human.

## 8. Runtime checks performed in this audit

Two real command runs back the worktree and push claims; everything else is
source evidence.

```text
$ git worktree add --no-checkout -b dsh-audit-branch .agents/worktrees/round-2 HEAD
second add rc=255: Preparing worktree (new branch 'dsh-audit-branch')
fatal: a branch named 'dsh-audit-branch' already exists

$ git worktree remove --force .agents/worktrees/round-1 && git branch -D dsh-audit-branch
Deleted branch dsh-audit-branch (was b1f3133).

$ git push -u origin main   # origin = /nonexistent/remote.git
push rc=128
Please make sure you have the correct access rights
and the repository exists.
local HEAD still: 67052ce round-2 work
```

Conclusion from those runs: branch collision is a hard error, cleanup is possible
but manual, and a push failure does not lose local work.

## 9. Native vs build summary

| # | Requirement | Native verdict | Must build in dsh-directwork |
|---|---|---|---|
| 1 | Goal rounds inside one session | **PASS** (`dsh-goal`, `dsh-goal-round-driver`, `dsh-tool-goal`) | acceptance-aware round prompt; rearm policy after restart/resume |
| 1b | Continuation across sessions/rounds | **FAIL** (driver is same-session) | project scheduler spawning the next Session + goal |
| 2 | Durable schedule, restart catch-up, new targets | **PASS** (`dsh-schedule`) | authoritative `nextRunAt`, tick tool, reconciliation |
| 3 | Conversation durability and crash repair | **PASS** (persistence, checkpoint policy, resume) | project/round handoff schema in `storageDomain` |
| 4 | Isolated worktree per round | **PASS** package / **FAIL** availability here | round→branch mapping, reuse/restore, cleanup, lock |
| 5 | Model request retry | **PASS** (`dsh-llm-retry`) | durable occurrence backoff, free-model allowlist, no paid fallback |
| 6 | Stop on acceptance, report blockers | **FAIL** for acceptance; **PASS** for blocker threshold | acceptance gate, blocker verification and reporting |
| 7 | Survive context exhaustion / session death / reboot / push failure | **PARTIAL** (compaction, resume, persistence) | recovery procedures, push retry, boot reconciliation |

Bottom line: DSH gives us the inner loop (goal rounds), a durable clock
(Schedule), a durable store (storageDomain), crash-safe session logs, and
request-level retry. It does not give us the outer loop: project state, round
scheduling across sessions, restart re-arming, acceptance gating, free-model
enforcement, worktree ownership, or GitHub delivery. Those are the `dsh-directwork`
build surface, and they are exactly where the project's invariants live.
