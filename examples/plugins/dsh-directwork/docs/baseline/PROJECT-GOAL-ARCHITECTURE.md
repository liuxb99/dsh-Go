# dsh-project-goal architecture (draft v1)

Long-term autonomous R&D project manager for DSH Go, composed as one plugin package:
a Cordis host service in `lib/` plus a declarative `dshGo` management surface.

## 0. Constraints

- Runs inside the DSH engine on each phone. The dsh-go app renders only what
  `package.json#dshGo` declares and the JSON views returned by `lib/`.
- Nine phones each run their own DSH Host. Cross-device authority must be a shared
  durable coordinator (DirectWork when configured), never process memory.
- Reuse DSH native services: `agents`, `agentTeams`, `worktrees`, `schedule`,
  `goals`, `storageDomain`, `agentDefaultModel`, `llm` retry, `skills`.
- No paid-model fallback. A model is usable only if it is explicitly allowlisted as free.
- No fixed round count as a stop condition. Only acceptance, explicit termination,
  or a human-decision blocker ends autonomous work (blocked goes to maintenance-like
  waiting, not silent retries).

## 1. Runtime topology

```
dsh-go app (phone)
  └─ DSH Host (one per phone)
       └─ dsh-project-goal plugin
            ├─ ProjectService   durable state + state machine
            ├─ Scheduler        durable nextRunAt + backoff + 30 min tick
            ├─ Coordinator      cross-device claim/lease/heartbeat/report
            ├─ Orchestrator     session spawn, team roster, worktree, continuation
            └─ dshGo surface    panel(strip/actions) for the management UI
```

One project round is a unit of work. Exactly one coordinator lease may own a round.
A phone that cannot claim does not spawn anything.

## 2. Durable records

All records live in one `storageDomain` table `projects` (JSON). Per-round records
live in `rounds` so history is append-only and bounded by retention.

```js
Project {
  version: 1,
  id, name, repoUrl, repoPath,
  goal, acceptance: [string],
  boundaries: { allowedPaths: [string], forbiddenPaths: [string], mergePolicy },
  budget: { maxAgents, maxConcurrency },
  modelPolicy: { allow: [modelId], prefer: [modelId] }, // free only
  status: 'active'|'paused'|'terminated'|'maintenance'|'blocked',
  phase: 'analysis'|'planning'|'implementation'|'review'|'integration'|'maintenance',
  createdAt, updatedAt,
  nextRunAt, backoff: { attempt, until, reason, errorCode } | null,
  activeRoundId: string|null,
  lastRound: { id, status, summary, sessionId, finishedAt } | null,
  progress: {
    summary, completed: [string], nextTasks: [string], blockers: [string],
    lastMainSha, lastPr, branch, worktreePath, handoff
  },
  model: { provider, model } | null,
  stats: { rounds, succeeded, failed, interrupted }
}

Round {
  version: 1, id, projectId, seq,
  status: 'claimed'|'running'|'interrupted'|'succeeded'|'failed'|'blocked'|'cancelled',
  owner: { deviceId, leaseId, leaseExpiresAt, heartbeatAt },
  base: { mainSha, branch, worktreePath },
  sessionId, teamId,
  startedAt, finishedAt,
  outcome: { summary, evidence: [string], nextTasks: [string], acceptanceMet: bool },
  error: { code, message } | null,
  recoveryOf?: roundId
}
```

`activeRoundId` is the single-writer guard inside a project. The coordinator lease is
the cross-device guard. Both must agree before work starts.

## 3. State machine

Project status:
- `active -> paused | terminated | blocked | maintenance`
- `paused -> active | terminated`
- `blocked -> active | terminated` (only after a human/merge decision)
- `maintenance -> active | terminated` (a new goal can reopen work)
- `terminated` is terminal.

Round status:
- `claimed -> running -> succeeded | failed | blocked | interrupted`
- `interrupted -> running` only by the same round's recovery attempt on a device
  that first reads the previous session/worktree; never a fresh parallel round.
- `succeeded|failed|blocked|cancelled` are terminal.

Invariants (tested in `test/domain.test.js`):
1. A project has at most one non-terminal round.
2. A round can be claimed only when its project is `active`, `nextRunAt <= now`,
   no backoff is active, and `activeRoundId` is null or equal to a recoverable round.
3. Round ids are deterministic per `(projectId, seq)`; a duplicate claim for the same
   round id is a no-op, not a second dispatch.
4. A terminal round must persist `progress.handoff` before `activeRoundId` is cleared.
5. `acceptanceMet` moves the project to `maintenance`; it never increments a round cap.
6. `paused`/`terminated` projects never spawn sessions; in-flight rounds are not killed
   silently (the UI reports them and the owner stops at the next safe boundary).
7. Backoff is durable and only cleared by a successful round or an explicit resume.

## 4. Scheduler

- One durable `nextRunAt` per project, plus a host-level tick every 30 minutes.
- On Host start, load projects and re-arm timers from `nextRunAt`; a restart never
  re-dispatches a round that is still non-terminal. This is the restart-recovery path.
- The tick is idempotent: `tick(now)` selects due projects in a stable order, claims,
  and dispatches. Two ticks for the same instant cannot dispatch twice (round guard).
- Optional mirror: one DSH `schedule` task (`new_once` control session) every 30 min
  calls the deterministic `project_goal_tick` tool. The plugin's own durable timer is
  the authority; Schedule is the native restart/delivery surface and the visible clock.
- Backoff: on `RATE_LIMIT`, `SERVER`, `TIMEOUT`, `TRANSPORT`, `EMPTY_RESPONSE`, set
  `nextRunAt = now + min(base * 2^attempt, max)` with jitter; never switch model to a
  paid one. On `AUTH`/permanent errors, block the project and report.

## 5. Round execution

`Orchestrator.runRound(project, round)`:
1. Coordinator claim (atomic compare-and-set on `activeRoundId` + lease).
2. Resolve free model from `modelPolicy` and the Host's configured models.
3. Ensure the repo checkout and create an isolated worktree
   (`ctx.worktrees.create`) on a `dsh/project/<projectId>/r<seq>` branch.
4. Create a fresh root Agent/Session (`ctx.agents.create`) with:
   - cwd = worktree path, preset = configured project preset;
   - setup: mount the project preset, install model selection, approval `never`,
     sandbox `workspace-write` (bounded by project boundaries).
5. Inject a self-contained handoff prompt: long-term goal, acceptance criteria,
   boundaries, latest progress, main/PR state, previous round summary, next tasks,
   and explicit "do not duplicate an unfinished round" instructions.
6. Create a DSH goal in the session and let the goal-round driver continue it.
7. Create the Team Lead roster programmatically (`ctx.agentTeams.spawnTeammate`)
   with roles from the project preset (planner, implementer, reviewer, verifier),
   and a task DAG (`createTask`). Respect `maxAgents`/`maxConcurrency`.
8. Wait for the Lead to reach idle + goal complete/blocked, with a wall-clock cap.
   Heartbeat the lease while running.
9. Collect evidence: session id, goal state, team task board, git diff/commit,
   tests run, acceptance verdict. Persist `progress.handoff`, then finish the round.
10. Report to the coordinator, release the lease, schedule the next round.

A round that loses its lease or is interrupted is marked `interrupted` with its
session id and worktree preserved. Recovery reads the previous session log and
worktree, then continues the same round; it never dispatches a parallel round.

## 6. Multi-device coordination

`Coordinator` interface (implementations: `LocalCoordinator`, `DirectWorkCoordinator`):

```js
claim({ projectId, roundId, deviceId, ttlMs }) -> { ok, lease } | { ok:false, reason, owner? }
heartbeat({ projectId, roundId, leaseId, ttlMs }) -> { ok, expiresAt }
release({ projectId, roundId, leaseId, outcome }) -> { ok }
recoverExpired({ projectId, now }) -> { roundId, previousOwner } | null
report({ projectId, roundId, phase, detail }) -> { ok }
```

- DirectWork is the shared authority when configured; the local implementation is
  only for one-device use and tests.
- Leases are time-bounded with a monotonic-ish expiry; a device that is asleep loses
  the lease and another device may reclaim the same round after a grace period.
- The project-level "mainline integrator" lease is a second, longer lease held by one
  device; only it may merge to main. Other devices may work on branches.
- Claim responses are idempotent by `(projectId, roundId, deviceId)`; a second claim
  by a different device while the lease is valid is rejected. This is the no-duplicate
  dispatch guarantee.
- Nine phones are simulated in tests with a shared fake coordinator and clock skew.

## 7. dsh-go management surface

`package.json#dshGo`:
- `panels`: `projects` (list + detail + actions) and `project-detail`.
- `composer.strip`: one line with active rounds / next run.
- `composer.actions`: `project-goal` opens the projects panel.

Panel view (v1 components): list of projects with status/phase/model/agents/next run;
detail with goal, acceptance, session ids, last result, and `actions` for
start/pause/resume/terminate. All mutations go through `ProjectService` and return
`{ refresh: true, toast }`.

## 8. Module contracts

| Module | Owns | Must not |
|---|---|---|
| `lib/domain.js` | schemas, state transitions, invariants, round ids | call services |
| `lib/store.js` | storageDomain adapter + memory store | mutate records in place |
| `lib/coordinator.js` | lease protocol, local impl | spawn agents |
| `lib/directwork.js` | DirectWork HTTP adapter | own project state |
| `lib/orchestrator.js` | session/team/worktree/goal lifecycle | own durable schema |
| `lib/models.js` | free-model allowlist, backoff | fall back to paid |
| `lib/ui.js` | dshGo handlers/views | mutate state directly |
| `lib/index.js` | Cordis wiring, timer, tools, entry | business logic |

## 9. Verification plan

| Requirement | Test |
|---|---|
| auto-create new session | fake agents service records `create()`; integration host test with real `dsh-agent` if available |
| auto-enable Agent Teams | fake `agentTeams` records roster/tasks; assert Lead + roles + DAG |
| cross-session continuation | round 1 state -> round 2 prompt contains handoff; new session id differs |
| multi-project concurrency | 3 projects due, `maxConcurrency` respected, independent rounds |
| restart recovery | serialize store, reload, assert no duplicate dispatch and timer re-armed |
| duplicate dispatch prevention | two devices claim same round: exactly one wins |
| nine phones | 9 simulated coordinators, shared fake store, randomized clock skew |
| acceptance stop | acceptance met -> maintenance, no further rounds |
| free-model only | paid-only config -> blocked, never selected |
| no-op tick | tick with no due projects spawns nothing |

Real-service verification (new conversation, team activation, worktree) is run in a
headless DSH host when the environment provides the required services; otherwise it
is marked BLOCKED with the exact missing service, never claimed as passed.
