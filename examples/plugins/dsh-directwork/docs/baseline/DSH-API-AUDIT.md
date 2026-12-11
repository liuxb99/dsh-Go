# DSH API Audit for `dsh-project-goal`

Read-only audit of the DeepSeek Harness (DSH) runtime on this Android/proot host, plus
`dsh-automation` and the dsh-go bridge, to decide what the new plugin can reuse.

## 1. Environment / versions

| Fact | Value | Evidence |
|---|---|---|
| DSH version | `0.2.2-rc.1` | `/opt/dsh/node_modules/@deepseek-ai/dsh/package.json` |
| Cordis | `~4.1.0` (`@deepseek-ai/cordis`) | same dependency block; `dsh-agent` peerDependencies |
| Installed package tree | 333 `@deepseek-ai/*` packages, `lib/index.js` + README only (no `src/`, no `.d.ts`) | `ls /opt/dsh/node_modules/@deepseek-ai` |
| Host OS | Android phone, Ubuntu 24.04 proot, no sandbox backend; file policy `danger-full-access` | session runtime context / `~/.dsh/AGENTS.md` |
| Storage backends installed | `dsh-storage`, `dsh-storage-domain`, `dsh-storage-json` only (no SQLite backend) | `ls /opt/dsh/node_modules/@deepseek-ai | grep storage` |
| dsh-automation | `@dsh-external/dsh-automation@0.1.7`, separate Cordis Host plugin | `/root/workspace/dsh-automation/package.json` |
| dsh-go plugin skill | `/root/.dsh/skills/dsh-go-plugin/SKILL.md` | loaded in this session |

**Evidence conventions.** `P:` = an installed package README (contract) and
`lib/index.js` (compiled implementation). Line numbers are from the installed
`lib/*.js`. Where a source file is not shipped (`.d.ts`/`src` absent), the API is
reconstructed from the compiled implementation and README, and that is stated.

---

## 2. Capability matrix

| # | Capability | Verdict | Native owner |
|---|---|---|---|
| 1 | Create/resume a root Agent + Session, cwd, preset, model pin | **Reuse directly** | `ctx.agents` (`dsh-agent` + `dsh-agent-loop`), `ctx.agentPresets` |
| 2 | Drive a session (followup/steer/inject/whenIdle/cancel/dispose) | **Reuse directly** | `Agent` methods |
| 3 | Model selection per session (`current`/`select`) | **Reuse directly** | `agent.model` (`AgentModel`) |
| 4 | Durable shared task board + teammate roster | **Reuse directly** | `ctx.agentTeams` (`dsh-experimental-agent-team`) |
| 5 | Team tools for model-facing agents | **Reuse directly (optional)** | `dsh-experimental-tool-agent-team` |
| 6 | Isolated git checkout per round | **Reuse directly (with caveats)** | `ctx.worktrees` (`dsh-experimental-worktree`) |
| 7 | 30-minute tick / restart-aware delivery | **Adapt** | `ctx.schedule` (`dsh-schedule`) |
| 8 | Long-running objective with automatic rounds | **Reuse directly** | `ctx.goals` + `dsh-goal-round-driver` |
| 9 | Durable key-value project state | **Reuse directly** | `ctx.storageDomain` (`dsh-storage-domain` + `dsh-storage-json`) |
| 10 | Discover configured models / free-ness | **Adapt** | `ctx.llm`, `ctx.agentDefaultModel`; free-ness is deployment-specific |
| 11 | Retry / backoff for model failures | **Reuse for LLM calls; build durable occurrence backoff** | `dsh-llm-retry` + provider `retryPolicy` |
| 12 | Skills in the spawned project session | **Reuse directly** | `ctx.skills` (`dsh-skill`) |
| 13 | Workspace registration / cwd attach | **Reuse directly** | `ctx.workspaceRegistry`, `ctx.workingDirectory` |
| 14 | Fresh-session executor, occurrence claim, run history, at-most-once | **Adapt from dsh-automation** (no service export) | `/root/workspace/dsh-automation/src/*` |
| 15 | Mobile native UI (panels, strip, actions) | **Reuse directly** | `ctx.dshGo` (`SKILL.md`) |

Verdict legend: **Reuse directly** = call the existing service as-is.
**Adapt** = the service exists but does not cover the full need; add policy around it.
**Build new** = no DSH service provides it.

---

## 3. Agent creation / resume / driving

### 3.1 Service

`ctx.agents` is `AgentRegistry extends Service` (`P: dsh-agent/lib/types/index.js:34`).
It injects `['sessionProjections']` (`:35`). It is only a registry/factory facade:
creation is provided by `dsh-agent-loop` through `setFactory()` (`:157-174`).

```ts
ctx.agents.create(options: CreateAgentOptions): Promise<AgentHandle>
ctx.agents.resume(options: ResumeAgentOptions): Promise<AgentHandle>
ctx.agents.get(id): Agent | undefined          // :365
ctx.agents.list(): Agent[]                     // :383
ctx.agents.roots(): Agent[]                    // :392
ctx.agents.isOwnedBy(id, parent): boolean      // :376
```

`CreateAgentOptions` / `ResumeAgentOptions` are not shipped as `.d.ts`; reconstructed
from the factory implementation (`P: dsh-agent-loop/lib/index.js:1924-2033`):

```ts
// create
{
  sessionId: SessionId
  agentOptions?: { provider?, model?, reasoningEffort?, maxTokens? }
  seed?: SessionEvent[]          // optional pre-existing events
  meta?: { cwd?: string, agentPreset?: string, [k: string]: scalar }  // Session header
  inheritedEventCount?: number
  setup?: (agentCtx: Context, agent: Agent) => void | (() => void) | Promise<...>
  signal?: AbortSignal
  parentAgent?: Agent           // omit => runtime root
}
// resume
{
  resumeSessionId: SessionId
  agentOptions?, setup?, signal?, parentAgent?
}
```

- `meta.cwd` must be an absolute path and `meta.agentPreset` a string; the Session
  header validator enforces this (`P: dsh-session/lib/index.js:1084-1091`).
- `setup(agentCtx, agent)` runs after `session/created`, before `agent/created`, and
  is composition-only; drive the agent only after creation resolves
  (`P: dsh-agent/README.md` § "Create or resume an agent").
- `AgentHandle = { agent, dispose() }` (`P: dsh-agent-loop/lib/index.js:1837-1840`);
  `dispose()` owns exact teardown (`:1447`).

### 3.2 Driving the Agent

`Agent` (installed as a same-named object, not a Cordis service):

```ts
agent.id, agent.session, agent.ctx, agent.options, agent.model, agent.inbox
agent.status                                  // 'idle' | 'running'   (loop :585)
agent.followup(input)                         // next-turn, wakes driver (:606)
agent.steer(input)                            // next-step, wakes driver (:609)
agent.inject(input)                           // next-step, does NOT wake (:612)
agent.cancel(cause, { keepInbox? }?)           // (:615)
await agent.whenIdle()                        // whole-agent quiescence (:835)
```

`input` is a model-facing message; the canonical builder is
`createUserMessage({ content, source })` from `@deepseek-ai/dsh-llm`.

### 3.3 Model selection

`agent.model` is `AgentModel` (`P: dsh-agent/lib/types/model-selection.js`):

```ts
agent.model.current(): { provider, model, reasoningEffort? } | undefined
agent.model.select({ provider, model, reasoningEffort? }): void   // appends model/selection
```

`current()` returns pending choice → last request choice → live `agent.options`.
`select()` affects the next unprepared step; it does not mutate `agent.options`.
`installModelSelection(agentCtx)` (`:124`, one argument in 0.2.2-rc.1) installs the
scoped model-switch notice listener.

Deployment default: `ctx.agentDefaultModel.currentSelection()` /
`saveSelection(next, options?)` (`P: dsh-agent-default-model/lib/index.js:39,58`).

### 3.4 Events

`agent/created` (`{ agent, source: 'startup'|'resume'|... , signal? }`),
`agent/disposed` (`{ agent }`), `agent/status` (`{ status }`), plus `agent/pre-step`,
`agent/request-error`, `agent/turn-stopping`, `agent/inbox/*`
(`P: dsh-agent/lib/types/index.js:335-359`; `lib/index.js:590-593`).

### 3.5 Recipe: fresh independent root Session with cwd + preset

```js
const handle = await ctx.agents.create({
  sessionId: SessionId(crypto.randomUUID()),
  agentOptions: { provider, model },            // pin the route
  meta: { cwd: project.cwd, agentPreset: presetId },
  setup: async (agentCtx) => {
    await ctx.agentPresets.mount(agentCtx, presetId)   // meta alone does not mount it
    // optional: sandbox/approval/tool guard/tools for this agent only
  },
})
await ctx.workspaceRegistry.get(workspaceId)?.attachSession(handle.agent.session.id)
handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }))
await handle.agent.whenIdle()
await handle.dispose()
```

`meta.agentPreset` records the preset; `ctx.agentPresets.mount(agentCtx, id)` actually
composes it (`P: dsh-agent-preset-registry/lib/index.js:703`). `dsh-automation` does both
(`P: /root/workspace/dsh-automation/src/executor.ts:148,151`).

---

## 4. Agent Teams

### 4.1 Service

`ctx.agentTeams`, `TeamService extends Service`
(`P: dsh-experimental-agent-team/lib/index.js:1450`), injecting

```js
static inject = ['agents', 'sessions', 'sessionPersistence', 'sessionProjections', 'subagents']  // :1451-1457
```

Config (`:1458-1463`): `maxMembers` 16, `maxTasks` 256, `maxMessageBytes` 65536,
`disposalTimeoutMs` 5000.

```ts
membership(agent): { root, id, role: 'lead'|'teammate', name }        // :1505
listMembers(agent): MemberView[]                                       // :1513
spawnTeammate(caller, { name, description, prompt, context: 'fresh'|'fork', provider, signal })
  : Promise<{ member }>                                                // :1522
sendMessage(caller, { target, content, signal }): Promise<{ messageId }> // :1531
createTask(caller, request): Promise<TaskView>                         // :1544
getTask(caller, id): TaskView                                          // :1553
listTasks(caller): TaskView[]                                          // :1561
updateTask(caller, { task_id, expected_revision, action, ... })        // :1570
waitForChange(caller, timeoutMs, signal): Promise<...>                 // :1580, 10s..1h
interrupt(caller, targetName): { previousStatus }                      // :1590
tryMembership(agent): Membership | undefined                          // :1598
```

Task actions observed in tool code: `claim`, `release`, `edit`, `set_dependencies`,
`complete`, `reopen`, `reassign`, `delete` (`P: dsh-experimental-tool-agent-team/lib/index.js:456-515`).

### 4.2 How a session becomes Team Lead

Every ordinary runtime root is the implicit Lead of a Team whose `TeamId` equals its
`SessionId`; there is no creation event, and durable Team state begins with the first
member/task record (`P: dsh-experimental-agent-team/README.md` § "Team identity and
roster"). So **any root session created by `ctx.agents.create` is already a Lead** when
the service is mounted. No opt-in API.

### 4.3 Programmatic roster / DAG

- Spawn: `spawnTeammate` validates Lead role (`:1024-1028`), appends a `provisioning`
  `team/member` record and flushes it (`:1044-1050`), then calls
  `ctx.subagents.startActivation({ delivery: 'parent', childId, provider, label, request: { prompt, parent: root }, signal })`
  (`:1054-1064`), then flushes the accepted initial prompt (`:1074`).
- Teammates are subagent children of the Lead (`parentSession = root`); `fresh` starts
  with no Lead history, `fork` captures the Lead's completed-turn prefix.
- Task DAG: `createTask(caller, { subject, description, blocked_by?, write_scopes? })`;
  readiness derives from `blocked_by` completion. `updateTask` is compare-and-set on
  `expectedRevision`.
- Durability: roster/task mutations append `team/member` / `team/task` to the Lead
  Session log and flush before success (`README.md` § "Durability model"). Messages are
  persisted in the target Agent's inbox, not in Team records.

### 4.4 Tool mounting

`@deepseek-ai/dsh-experimental-tool-agent-team` (`name = 'tool-agent-team'`,
`inject = ['tools', 'agentTeams', ...]`, `P: lib/index.js:7-11`) registers scoped tools
per Team member (`:539`): `spawn_teammate`, `send_message`, `list_agents`, `wait_agent`,
`interrupt_agent` (config-gated), `team_task_create/list/get/update`.

### 4.5 Can a parent plugin drive another session's team?

The service methods take an **exact live Agent** as the authority credential and check
Team membership, not the caller's Cordis context (`:1505-1592`). Therefore a plugin
that holds the root `Agent` (e.g. from `handle.agent`, or `ctx.agents.get(sessionId)`)
can call `ctx.agentTeams.spawnTeammate(rootAgent, …)` on that session's behalf.
Constraints: only the Lead may spawn/interrupt/reassign; all state is in that Lead's
Session log; no cross-process coordination (`README.md` § "Known Limitations").
Whether deployments consider that desirable is a product policy, not an API limit
(no guard was found) — **UNVERIFIED** as an intended use case.

---

## 5. Worktrees

Service `ctx.worktrees`, `WorktreeService extends Service`
(`P: dsh-experimental-worktree/lib/index.js:200`), injecting

```js
static inject = ['workingDirectory', 'fs', 'subprocess', 'sandbox', 'sandboxPolicy']  // :202-208
```

Config (`:209-218`): `directory` `.agents/worktrees`, `namePrefix` `dsh-`,
`gitCommand` `git`, `nodeCommand` `node`, `timeoutMs` 60000, `graceMs` 3000,
`maxOutputBytes` 65536.

```ts
ctx.worktrees.create(agent, { name?, from? }, signal?, onPhase?):
  Promise<{ path, branch, baseCommit, repositoryRoot }>       // :253-262
ctx.worktrees.restore(agent, { path, branch, baseCommit, repositoryRoot }, signal?, onPhase?):
  Promise<{ path, branchRecreated }>                          // :278-287
```

- `create` calls `ctx.workingDirectory.set` to enter the checkout (`README.md` § "Use
  this package"); `restore` does **not** change cwd.
- `from` defaults to `HEAD`; staged/unstaged/untracked files are not copied.
- Branch naming (`README.md`): `request.name`, else `${namePrefix}${uuid8}-${rand4}`
  from the Session id UUID (e.g. `dsh-6b1f02c4-9a3e`); `generatedWorktreeName` exports
  the same rule.
- Cleanup/retention: **none**. Leaving keeps files and branch; no delete API exists.
  Worktree removal/branch deletion belongs to the user or another consumer
  (`README.md` § "Known Limitations").
- Model-facing tools live in `@deepseek-ai/dsh-experimental-tool-worktree`.

---

## 6. Schedule

### 6.1 Service

`ctx.schedule`, `ScheduleService extends Service`
(`P: dsh-schedule/lib/index.js`), injecting

```js
static inject = ['agents', 'sessions', 'storageDomain', 'sessionPersistence']  // :2095-2100
```

Optional `sessionController` supplies `resolveWebAgent` (`:2116-2130`).

```ts
ctx.schedule.create({ title, prompt, timing, target? }, actorSessionId?, signal?): Task  // :2239
ctx.schedule.edit({ id, action: 'update'|'delete', patch?, expectedUpdatedAt? }, actorSessionId?, signal?) // :2414
ctx.schedule.list({ active?, limit?, offset? }): { items, showed, total, limit, offset } // :2279
ctx.schedule.catalog()                                                                   // :2307
ctx.schedule.view({ id })                                                                // :2315
ctx.schedule.history({ id, limit, before? })                                             // :2327
ctx.schedule.run({ id }, signal?): Task | { code: 'schedule_execution_pending' }         // :2356
ctx.schedule.deleteInactive(): number                                                    // batch
ctx.schedule.deliveryLimits(): { newSessionIntervalSeconds }
```

### 6.2 Timing and target kinds

`timing.kind` ∈ `after` (seconds), `at`, `every` (≥60 s), `daily`, `weekly`, `cron`,
`rrule` (`README.md` § "Use this package").

`target` (`P: lib/index.js:1565-1583`):

```ts
{ kind: 'session', sessionId }
{ kind: 'new_once', sessionId?, create?: { cwd?, agentPreset? } }   // reserve one, reuse
{ kind: 'new', create?: { cwd?, agentPreset? } }                    // fresh every delivery
```

The model tool maps `this_session` → `session` (`P: dsh-tool-schedule/lib/index.js:486-496`).

### 6.3 Delivery, restart, catch-up

- Delivery enqueues a user message with `source: { kind: 'schedule' }` via
  `agent.followup(message)`, then awaits `ctx.sessions.flush` (`P: lib/index.js:1383-1400`).
- Tasks survive restarts, but the Host must be running. After downtime **only the latest
  missed occurrence per task is delivered** (`README.md:12,247`).
- Delivery commits (reservation → message → receipt → next occurrence) are separate, so
  a crash can duplicate delivery (`README.md:177`).
- Failed delivery retains the task and warns; there is no retry loop (`README.md:279`).
- Delivery floor 60 s (or `newSessionIntervalSeconds` for `new`) (`README.md:285`).

### 6.4 Events and "react before delivery"

- The only emitted event is `schedule/changed` after a commit (`P: lib/index.js:2534`).
- `schedule/resolve-agent` is a **waterfall** used to resolve a delivery target
  (`:1498`); `sessionController` may provide the fallback.
- There is **no documented pre-delivery veto/cancel hook**. A plugin can observe after
  the fact: `schedule/changed`, `agent/inbox/inserted`, or Session events.
- For a 30-minute project tick: create one `every: 1800` task targeting `new_once`
  (control session) or `new` (fresh session), with a deterministic prompt that calls a
  `project_goal_tick` tool. Keep the plugin's own durable `nextRunAt` authoritative;
  Schedule is the restart/delivery clock and UI surface.

---

## 7. Goals

### 7.1 Service

`ctx.goals`, `GoalService extends Service`
(`P: dsh-goal/lib/index.js:588`), injecting `['agents', 'sessionProjections']` (`:588`).

```ts
ctx.goals.get(agent): GoalView | undefined                              // :616
ctx.goals.create(agent, { objective, maxGoalRounds? }): GoalView        // :640
ctx.goals.edit(agent, { id, revision }, { objective?, maxGoalRounds? }) // :662
ctx.goals.pause(agent, ref)                                             // :681
ctx.goals.resume(agent, ref)                                            // :691
ctx.goals.complete(agent, ref)                                          // :711
ctx.goals.block(agent, ref, reason)                                     // :725
ctx.goals.clear(agent, ref)                                             // :741
```

`GoalView` = objective, phase (`active|paused|blocked|complete`), roundsStarted,
maxGoalRounds, blocker reason, activation (`armed|disarmed`). Mutations are
compare-and-set on `{ id, revision }`; durable authority is the `goal/change` event in
the Session log. Activation is process-local; every `agent/created` edge disarms.

### 7.2 Round driver

`dsh-goal-round-driver` is a separate, zero-config plugin (`P: README.md`). When the
agent is idle, the goal is active + armed and rounds remain, it queues one
`<goal_round>` prompt; only an admitted goal-sourced user message consumes a round.
It stops on completion/pause/block, max-tokens, durability failure, cancellation, cap
(with blocker `round-limit`), or unload. After resume/fork an active goal stays
disarmed until an explicit `resume`.

### 7.3 Can a plugin create a goal in a newly spawned session?

Yes, **after** `ctx.agents.create()` resolves and the agent is live:
`ctx.goals.create(handle.agent, { objective })`. The service rejects only when the
agent is not the exact live registry entry (`P: lib/index.js:773`). Since `agent/created`
already fired, the new goal is armed and the round driver will continue it. Calling it
from `setup()` would fail (agent not yet published) and should not be attempted.

---

## 8. Storage

`ctx.storageDomain` (`DomainFacility`, `P: dsh-storage-domain/lib/index.js:414`)
over `ctx.storage` backends.

```ts
defineDomain({ name, version, tables: { [t]: domainTable(zodSchema) }, global?, initial? }) // :61
ctx.storageDomain.open(spec): Promise<Domain>                                                // :414
domain.table(name): { get(key), entries(), keys(), get size,
  put(key, value): Promise<void>, update(key, fn): Promise<T>, delete(key): Promise<boolean>,
  deleteMany(keys): Promise<number>, refresh(key)? }                                          // :186-340
domain.global.get() / .set(value)                                                             // :186
await domain.close()                                                                         // :207
```

- Writes are durable before they resolve, serialized per domain, and emit
  `domain/changed` after the commit point. Reads are synchronous from memory.
- `update` throws `missing-key` when absent; backend `unknown-state` quarantines the
  domain until close/reopen.
- Cross-process limits: memory is authoritative per process; the JSON backend has
  **no cross-process write locking** (`P: dsh-storage-json/README.md:143`), and
  `dsh-automation` treats `storageDomain` as a single-process consistency boundary
  (`P: /root/workspace/dsh-automation/docs/DESIGN.zh-CN.md` §11). Multi-host access
  requires an external coordinator (as the project architecture already assumes).
- Suitable for project state: yes, with per-record layout for frequently updated
  large units; keep one domain and close it from your own `ctx.effect`.

---

## 9. Model selection and "free" models

- Default: `ctx.agentDefaultModel.currentSelection()` → `{ provider, model,
  reasoningEffort? }`; `saveSelection(next, options?)` writes the profile patch
  (`P: dsh-agent-default-model/lib/index.js:39,58`).
- Registry: `ctx.llm.listProviders()` (`P: dsh-llm/lib/index.js:2157`),
  `await ctx.llm.listModels(provider)` (`:2346`),
  `await ctx.llm.resolveModelInfo(provider, model, signal?)` (`:2376`).
- Model metadata contains provider, id, name, description, input modalities, catalog
  `badge`, context window, default max tokens, reasoning efforts, system-prompt update
  mode, tool update mode. **It contains no price, cost or free flag.**
- "Free" is a deployment/plugin concept, not a DSH core concept. On this host the
  SubQ free model is an ordinary adapter model id (`subq-savant-1.4-free`) and the
  opt-in free channel belongs to the third-party `dsh-opencode-go` plugin
  (`freeEnabled: true`, `/root/.dsh/profiles/web/cordis.patch.yml:340,353,380`;
  `P: dsh-opencode-go/README.md:172`).
- Pin per session: pass `agentOptions: { provider, model }` at create and/or call
  `agent.model.select({ provider, model, reasoningEffort? })` before the first step.
- Avoid paid fallback: DSH core has no cross-provider automatic fallback; retries stay
  on the same route. The risk is a *null* model target that follows the live global
  default later (as `dsh-automation` allows). Pin an explicit allowlisted provider/model
  and re-check it against `listModels` before dispatch.
- **UNVERIFIED:** a general API that answers "is this model free?". No such field was
  found in `dsh-llm`, `dsh-agent-default-model` or the model-selection UI packages.
  Free-ness must come from deployment policy (an allowlist in your plugin config).

---

## 10. Retry / backoff

- `dsh-llm-retry` is a function plugin with no config. The policy lives on each
  provider adapter profile (`P: dsh-llm-retry/README.md`).
- `retryPolicy` schema (`P: dsh-llm/lib/index.js:490-540`):
  `{ mode: 'normal'|'always', maxRetries, retryableCodes, backoff: { initialDelayMs,
  maxDelayMs, jitterRatio } }`. Defaults: normal mode, 5 retries, codes
  `EMPTY_RESPONSE, RATE_LIMIT, SERVER, TIMEOUT, TRANSPORT`, exponential 500 ms → 10 s,
  10% jitter.
- Retries run on the `agent/request-error` waterfall. Each scheduled retry appends a
  durable `llm/retry` event before waiting, then `llm/retry-started`; the loop re-runs
  the failed step inside the same open turn. `Retry-After` replaces local backoff when
  within bounds. Each retry is another billed provider request.
- Raw `ctx.llm.stream()` calls are single-attempt.
- For durable **occurrence** backoff (project round failed, retry in N minutes after a
  restart), implement it in `dsh-project-goal` durability (e.g. `nextRunAt` + `backoff`
  in your storage domain) and reuse `dsh-llm-retry` only for the model request itself.

---

## 11. Skills

`ctx.skills` (`SkillRegistry`, `P: dsh-skill/lib/index.js:132`):

```ts
await ctx.skills.list({ scope?, cwd?, signal? }): SkillSummary[]     // :224
await ctx.skills.snapshot({ ... }): { skills, complete }              // :234
await ctx.skills.get(name, { scope?, cwd?, signal? }): Skill | undefined // :250
ctx.skills.register(skill)                                            // :193
ctx.skills.registerProvider(provider)                                 // :147
```

`scope` selects an agent's preset layers, `cwd` selects project roots. A spawned
project session with `meta.cwd` set to the repo gets that repo's skills through the
normal catalog; the plugin does not need to re-implement skill loading. `dsh-skill-filesystem`
is the local provider, `dsh-tool-skill` the model-facing tool.

---

## 12. Workspace registry and cwd

### 12.1 `ctx.workspaceRegistry`

`WorkspaceRegistry extends Service` (`P: dsh-workspace/lib/index.js:351`),
injecting `['storageDomain', 'sessionPersistence']` (`:355`).

```ts
await ctx.workspaceRegistry.create(path, title?): Workspace      // :428
ctx.workspaceRegistry.get(id): Workspace | undefined             // :465
ctx.workspaceRegistry.list(): Workspace[]                        // :474
ctx.workspaceRegistry.initializeDefault(resolveDirectory)        // :445
await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity? }) // :546
await ctx.workspaceRegistry.unarchiveSession(sessionId)          // :573
ctx.workspaceRegistry.pinSession(sessionId)                      // :598
```

A Session joins the project of the directory it runs in (`README.md:73`), so creating
the Agent with `meta.cwd` equal to the registered Workspace path is enough. For an
explicit check/attach use `workspace.attachSession(sessionId)` (`P: lib/index.js:111`),
which validates the stored header `cwd` against the workspace path (`:114-122`).

### 12.2 `ctx.workingDirectory`

`WorkingDirectoryService` (`P: dsh-working-directory/lib/index.js:13`), injecting
`['fs', 'sessionProjections', 'systemPrompt']` (`:13-17`):

```ts
ctx.workingDirectory.get(session): string                 // :80
ctx.workingDirectory.set(agent, path, signal?): Promise<string>  // :118
ctx.workingDirectory.ensure(agent, signal?): Promise<string>     // :94
```

`set` validates the directory through `fs`, commits `working-directory/change`, and
queues a user-context notice. It never widens sandbox grants and does not move existing
processes. Use it to move a session into a worktree (as `ctx.worktrees.create` does).

---

## 13. dsh-automation reuse verdict

### 13.1 What it is (integration surface)

- Shape: a **Cordis Host function plugin** called `dsh-automation`
  (`P: /root/workspace/dsh-automation/src/index.ts:11`), not a `Service`. It registers
  **no service name**; `AutomationService` is a plain class opened inside its own
  `ctx.effect` (`src/service.ts:111,165`).
- `inject` (`src/index.ts:12-15`): `storageDomain, agents, sessions, workspaceRegistry,
  agentDefaultModel, agentPresets, tools, connection, settings`.
- Exports: `export type * from './types.ts'` and `automationDomainSpec`
  (`src/index.ts:182-183`). The package also exports `./client` for the Web UI
  (`package.json` `exports`).
- Durable domain: `name: 'dsh_automation'`, `version: 1`, tables `definitions`, `runs`
  (`src/domain.ts:129-136`).
- Host RPC: `ctx.connection.rpc.handle('/dsh-automation', handler, { authority: 'loopback' })`
  (`src/rpc.ts:210-211`) for the Web client only.
- Agent tools (registered on each eligible root agent's `agent.ctx`):
  `automation_create`, `automation_list`, `automation_update`, `automation_runs`,
  `automation_run_now`, `automation_delete` (`src/tools.ts:153-301`), behind a
  human-approval waterfall (`src/index.ts:39-59,153-161`).

### 13.2 Component-by-component verdict

| Component | Verdict | Why / how to integrate |
|---|---|---|
| Durable occurrence claim | **Reuse concept, adapt code** | `occurrenceKey = automationId + definitionRevision + scheduledFor`, stable run id, dedupe before dispatch (`docs/DESIGN.zh-CN.md` §4.2; `src/service.ts:594-627`). Not exported as a library; copy/adapt into your domain. |
| Fresh-session executor | **Adapt** | `ctx.agents.create` + `meta.cwd/agentPreset` + setup installs preset/model/sandbox/approval/guard (`src/executor.ts:145-159`). Reusable pattern; two API drifts (below). |
| Run history | **Reuse model, rebuild storage** | `runs` table with bounded retention, `unread`, `summary`, `error`, `sessionId` (`src/service.ts` pruning paths). Its domain is not yours; replicate the record shape. |
| Model target snapshot | **Adapt** | Nullable `provider/model/reasoningEffort` triplet, null pair = follow live default (`src/domain.ts` `targetSnapshot`; `src/executor.ts:99-110`). For no-paid-fallback, never use the null pair. |
| Permission modes | **Adapt** | Only `read-only` / `workspace-write`, approval `never` (`src/executor.ts:155-156`). Uses `setSandboxMode` / `setApprovalPolicy`, both present in 0.2.2-rc.1. |
| Restart recovery | **Reuse concept, adapt code** | `queued`/`running` → `failed(host_interrupted)` on open (`src/service.ts:902-917`); no silent re-run. |
| At-most-once dispatch | **Reuse concept, adapt code** | Persist claim before Agent creation; no exactly-once external side effects (`docs/DESIGN.zh-CN.md` §5.5). |

### 13.3 API drift against installed DSH 0.2.2-rc.1

1. `installModelSelection(agentCtx, { current, assembled })`
   (`src/executor.ts:152`) vs one-argument
   `installModelSelection(agentCtx)` (`P: dsh-agent/lib/index.js:231`). **Must adapt.**
2. `import type {} from '@deepseek-ai/dsh-agent-presets'`
   (`src/executor.ts:5`, `src/service.ts:6`) — that package is not installed; the
   current service is `@deepseek-ai/dsh-agent-preset-registry` providing
   `ctx.agentPresets` with `mount(ctx, id)`.
3. `ctx.agentPresets.mount(agentCtx, preset)` matches current API (`P: .../lib/index.js:703`).
4. `setSandboxMode` / `setApprovalPolicy` exist (`P: dsh-sandbox-policy/lib/index.js:40,186`;
   `P: dsh-user-approval/lib/index.js:82,248`).
5. `ctx.tools.guard(fn)` exists (`P: dsh-tools/lib/index.js:762`).
6. `agentCtx.agent` is used by the executor (`src/executor.ts:153`); the exact accessor
   is provided by the agent scope. **UNVERIFIED** where it is defined (no source in the
   installed tree).

### 13.4 How another plugin can integrate

There is **no service, tool API or library entry point** to call `dsh-automation`.
Options, in order of preference:

1. **Adapt the code** (recommended): copy `executor.ts` + the claim/dispatch/recovery
   subset into `dsh-project-goal` and own your domain. It is MIT-licensed.
2. **Fork and export a service**: add `ctx.set('projectAutomation', …)` or a Cordis
   `Service` to a fork, then depend on it.
3. **Share the storage domain only**: `automationDomainSpec` is exported, so you could
   open `dsh_automation` yourself and read `runs` for history. This fails with
   `already-open` while the automation plugin has it open, and couples you to its
   record version. Not recommended.
4. **RPC** (`/dsh-automation`) is loopback-only and intended for the Web client; a
   Host plugin should not use it.

---

## 14. dsh-go bridge (`ctx.dshGo`)

Documented by `SKILL.md` (loaded in this session); the bridge implementation is **not**
in the installed `/opt/dsh` tree, so exact TypeScript signatures are **UNVERIFIED**.

| Surface | Usage (documented) | Evidence |
|---|---|---|
| `ctx.dshGo.on(id, (scope, event) => effect)` | Composer/message actions, panel actions, session actions | `SKILL.md:121,166` |
| `ctx.dshGo.strip(id, (scope, emit, caps) => cleanup)` | One-line status above the composer | `SKILL.md:124-130` |
| `ctx.dshGo.panel(id, { view, data, actions })` | Full page/sheet; `view(scope,caps)`, `data(scope,emit,caps)` | `SKILL.md:132-140` |
| `ctx.dshGo.media(id, (scope,{key,signal}) => { body, contentType })` | TTS/audio bytes | `SKILL.md:239` |
| `ctx.dshGo.micro(id, { data })` | Captions `{ text ≤240, progress 0..1 }` | `SKILL.md:240` |
| `ctx.dshGo.onCapability((scope,{event}) => …)` | `audio.ended`, `voice.speechStart`, … | `SKILL.md:241` |
| `ctx.dshGo.readPickedFile(handle)` | Bytes for a system-picked file inside the pending callback | `SKILL.md:225` |

- Effects returned from handlers: `insert`, `toast`, `copy`, `link`, `open`, `command`,
  `refresh`, `patch`, or `{ pending, result }` for deferred work (`SKILL.md:148-172`).
- The App draws only what `package.json#dshGo` declares plus the JSON view tree; the
  plugin code runs in the DSH engine (`SKILL.md` intro; `template/lib/index.js:1-4`).
- **Can `lib/index.js` inject normal DSH services in the same plugin? Yes.** It is an
  ordinary Cordis plugin row (`cordis.patch.yml` in `template/`), and a real installed
  plugin demonstrates the combination:
  `ctx.inject(['dshGo', 'opencodeGoUsage', 'opencodeGoModels'], ready => { const bridge = ready.get('dshGo'); … })`
  (`P: /root/.dsh/profiles/web/node_modules/dsh-opencode-go/lib/index.js:8755-8756`).
- Constraints from the skill: always register bridge handlers inside
  `ctx.inject(['dshGo'], …)` because the bridge exists only on dsh-go hosts
  (`SKILL.md:52`); views use only documented components and bounded fields
  (`SKILL.md:176-220`); no secrets in views/manifests; no side effects without a tap;
  `insert` never auto-sends (`SKILL.md` § "规矩"); plugin code changes need an engine
  restart, manifest changes are re-read (`SKILL.md` step 7).

---

## 15. Risks and limitations

1. **dsh-automation is not a reusable library.** No service export; only the domain spec
   and types are public. Direct reuse means code adaptation or a fork.
2. **Its code predates/diverges from 0.2.2-rc.1** (`installModelSelection` arity,
   `dsh-agent-presets` import). Blind copy will not compile/run.
3. **Schedule has no pre-delivery veto** and can duplicate a delivery after a crash.
   Do not make Schedule the single authority for a project round.
4. **Single-process storage.** `storageDomain` has no cross-process locking; nine
   phones require the external coordinator the project architecture already plans.
5. **Agent Teams is experimental**, no stability promise, one shared checkout, flat
   immutable roster, no automatic task-owner release, no cross-process mailbox.
6. **Worktrees are retained forever.** There is no delete API; the project must own
   cleanup or accept disk growth (a real concern on a phone).
7. **Goal continuation is disarmed on every session start.** A plugin must explicitly
   `resume` after a restart if autonomous rounds should continue.
8. **"Free model" is not a core DSH fact.** Enforce an explicit allowlist; never rely
   on a null model target following the live default.
9. **`ctx.dshGo` exists only on dsh-go hosts.** All UI contributions must degrade
   gracefully on plain DSH.
10. **No sandbox on this Android/proot host**; unattended runs must be bounded by an
    explicit tool allowlist and approval policy, not by a sandbox assumption.
11. **Retries are billed.** Always-mode retry can loop indefinitely until disposal.

---

## 16. Recommended architecture for `dsh-project-goal`

Compose, do not reimplement:

```
dsh-project-goal (one Cordis Host plugin, also a dsh-go native plugin)
├─ ProjectService      storageDomain 'project_goal' (projects, rounds, settings global)
├─ Scheduler           own durable nextRunAt/backoff + 30-min tick
│                       optional mirror: ctx.schedule task -> deterministic tick tool
├─ Coordinator         lease/claim over the shared durable coordinator (DirectWork)
├─ Orchestrator        ctx.agents.create (fresh root, meta.cwd + preset)
│                       ctx.agentPresets.mount, agent.model.select (pinned free route)
│                       ctx.workingDirectory / ctx.workspaceRegistry.attachSession
│                       optional ctx.worktrees.create for isolation
│                       ctx.goals.create + dsh-goal-round-driver for continuation
│                       optional ctx.agentTeams (Lead of the round session)
│                       ctx.skills (project skills, automatic by cwd)
├─ Retry               dsh-llm-retry for model requests; own durable round backoff
└─ dshGo surface       panels/strip/actions; tool cards via presentationMeta
```

### Service composition by concern

| Concern | Compose | Do not reimplement |
|---|---|---|
| Spawn/drive session | `ctx.agents.create`, `agent.followup/steer/inject/whenIdle/cancel/dispose` | inbox, loop, persistence |
| Preset / cwd | `meta.cwd`, `meta.agentPreset` + `ctx.agentPresets.mount`, `ctx.workingDirectory.set` | preset composition |
| Model pinning | `agentOptions` + `agent.model.select`; discover via `ctx.llm.listModels` | adapter/route resolution |
| Continuation | `ctx.goals` + `dsh-goal-round-driver` | round prompt loop |
| Team | `ctx.agentTeams` (+ tool package if the model must manage it) | roster/task CAS |
| Isolation | `ctx.worktrees.create/restore` + own cleanup | git worktree mechanics |
| State | `ctx.storageDomain` | file locking, JSON layout |
| Clock | `ctx.schedule` as delivery/restart surface; own timer for authority | recurrence math |
| Retry | `dsh-llm-retry` (provider policy) | backoff for model calls |
| Skills | `ctx.skills` via session cwd | skill discovery |
| UI | `ctx.dshGo` declarative surfaces | Flutter UI |

### Build new (no DSH owner)

- Project/round state machine and acceptance policy.
- Cross-device lease/heartbeat/report (external coordinator).
- Durable occurrence claim and at-most-once dispatch for project rounds (adapt
  dsh-automation).
- Free-model allowlist and no-paid-fallback guard.
- Run-history retention and recovery UX.

---

## 17. Explicitly unverified

| Item | Why |
|---|---|
| Exact `CreateAgentOptions` / `ResumeAgentOptions` / `AgentHandle` `.d.ts` shapes | Only compiled `lib/index.js` is installed; no `.d.ts`/`src` shipped. Reconstructed from implementation. |
| `ctx.dshGo` exact TypeScript signature and all methods | Bridge implementation is not in the installed tree; documented only by `SKILL.md`. |
| Whether `schedule/resolve-agent` can redirect or veto a delivery | It is a waterfall, but no documented contract for cancellation; not tested. |
| General "is this model free?" API | No pricing/free field found in core model metadata. |
| `agentCtx.agent` accessor origin | Used by dsh-automation; not found in the installed compiled packages. |
| `ctx.skills` / `ctx.storageDomain` inject lists | No `static inject` found for those services in the compiled output. |
| Intended-ness of a parent plugin driving another session's Team | API permits it (caller Agent is the credential); no documented policy. |
| SQLite storage backend behavior | `dsh-storage-sqlite` is not installed on this host. |
