# R01-D — Android online/background intake and heartbeat

Round: R01 (audit wave) · Agent D · Branch `rd/d-android` · 2026-12-11
Host: the real Android phone this session runs on (Samsung SM-S9360, Android 17 / SDK 37),
Ubuntu 24.04 proot, no Root.

Tags: **PASS** = measured on this device in this session · **PARTIAL** = documented or
inferred from the app's own output, not verified at the Android system API level ·
**FAIL** = attempted and the capability is not available · **NOT_TESTED** = needs a
condition this session cannot create (screen lock, second device, live DirectWork).

Evidence sources used:

- live shell inside the engine's Ubuntu/proot (`bash`), `/proc`, `/sys`;
- `mcp__phone__diagnostics` (engine-side app diagnostics; works even when the UI
  bridge is blocked);
- `$DSH_HOME/dsh-app/diagnostics.md` (app-written snapshot);
- the app's own installed user guide under `$DSH_HOME/skills/dsh-go-guide/`;
- the DirectWork repo at `/root/workspace/DirectWork` (SQL/Go contracts);
- prior audits in this repo: `docs/baseline/DSH-API-AUDIT.md`,
  `docs/baseline/DIRECTWORK-AUDIT.md`,
  `/root/workspace/dsh-go-rd/audit/SESSION_RESUME_AUDIT.md`.

## 0. What could not be measured, and why

**FAIL / blocker:** every UI-driving phone tool (`mcp__phone__screen`, `mcp__phone__android_shell`,
`mcp__phone__apps`, …) is refused by the app with:

```
Error: 上次手机任务中断或未能保存结束状态，操作结果可能已经发生。本次未执行。请先在手机操控页核对中断提示。
```

That is a persisted "interrupted phone task" state that only the user can clear on the
phone-control page; no user is present in this round. Consequences:

- no `getprop`, `dumpsys`, `settings`, `logcat`, `input keyevent` (screen off/on);
- no independent verification of foreground-service state, Doze whitelist or screen state;
- the screen-off / backgrounded experiment cannot be driven from inside the session.

**FAIL:** Android system binaries are not usable from the proot even though `/system`
is bind-mounted:

```
$ /system/bin/getprop ro.build.version.release
bash: /system/bin/getprop: Operation not permitted
$ ls /system/bin
ls: cannot open directory '/system/bin': Permission denied
```

(SELinux denies the app domain; no Root.) `mcp__phone__diagnostics` works because it
runs on the engine side, not through the phone-control bridge.

## 1. What this device actually is

All values below are from `mcp__phone__diagnostics` section `summary`
(`generatedAt 2026-12-11T06:58:07Z`; also written to `/root/.dsh/dsh-app/diagnostics.md`)
and from the shell.

| Fact | Value | Tag | Evidence |
|---|---|---|---|
| Manufacturer / model | `samsung` / `SM-S9360` | PASS | diagnostics `device` JSON |
| Android | `17`, `sdkInt 37`, ABI `arm64-v8a` | PASS | diagnostics `device` JSON |
| Kernel | `6.6.127-android15-8-p51d15ae-… aarch64` | PASS | `uname -a` |
| CPUs / RAM | 8 cores, 11 138 MB total, MemAvailable 4.27 GiB → 3.35 GiB during this round; CPU affinity observed varying between 4 and 8 CPUs | PASS | diagnostics; `nproc`; `/proc/meminfo`; `/proc/self/status` |
| App | `1.8.2+12110132` (`versionName 1.8.2`) | PASS | diagnostics `app` JSON |
| Engine runtime | `r15-dsh0.2.2-rc.1-node24.22.1-ubuntu24.04.5-131e0cae737e` | PASS | diagnostics `runtime` JSON |
| DSH / Node / proot | `0.2.2-rc.1` / `24.22.1` / `5.1.107.104` | PASS | diagnostics `manifest`; `dsh --version` |
| Ubuntu | `24.04.5 LTS` | PASS | `/etc/os-release` |
| Engine mode | `tawcroot` proot launch, `mode normal`, `safeState off` | PASS | diagnostics `runtime`; engine log |
| Storage | 221 G total, 196 G used, 26 G free (89 %) | PASS | `df -h /` |
| Engine process | pid 9992, RSS ≈ 1.13 GB, 10 threads, ppid 9539 (app) | PASS | `/proc/9992/status` |
| Engine listen address | `127.0.0.1:3080` only | PASS | engine cmdline `--host 127.0.0.1 --port 3080`; `curl http://127.0.0.1:3080/` → `401` |

### Battery optimization / data saver / notifications

**PARTIAL.** The app writes this line at every engine start (engine log, repeated
many times):

```
[mono=54041067ms] [dsh-app] background policy: battery optimization off, data saver off, notifications on
```

So as the app reads Android's settings: battery optimization is disabled for DSH Go
(i.e. the app is exempt from Doze/App Standby), Data Saver is off, notifications are
on. I could not verify this with `dumpsys deviceidle whitelist` / `dumpsys power`
(section 0 blocker).

### Foreground service

**PARTIAL / NOT_TESTED.** No `dumpsys activity services` was possible. What the running
system does show:

- The app's own guide says the local engine is kept alive with the *"engine running"
  notification* plus battery-optimization exemption and a Recents lock
  (`$DSH_HOME/skills/dsh-go-guide/en/11-faq.md:36`): *"Android (local): disable battery
  optimization, keep the "engine running" notification, and lock the app in Recents."*
  An Android notification of that kind implies a foreground service, but that is a
  documentation inference, not a system observation.
- The same guide says the *remote* connection path has *"a dedicated service keeps
  remote connections alive without an app time limit"* (`en/11-faq.md:38`).
- Historical process-exit records (diagnostics `evidence.processExits`) show the app's
  process leaving at `importance: 400` (= `IMPORTANCE_CACHED` on modern Android) with
  `reason: 3` (low memory), `reason: 10` (user requested), `reason: 13` (other):
  `{"at":1796920299161,"reason":3,"status":0,"importance":400,"pssKb":0,"rssKb":91632}`.
  Whatever process those records describe, the engine has been reclaimable at cached
  importance before; a foreground service was not protecting it in those moments.

### Network state

**PASS** (from inside the proot):

```
$ hostname -I
10.132.86.143 10.105.158.239 10.132.22.63 100.93.115.96 2401:e180:... fd7a:115c:a1e0::1701:7390
$ getent hosts supabase.co
76.76.21.21     supabase.co
$ curl -sS -m 8 -o /dev/null -w '%{http_code} %{remote_ip}\n' https://supabase.co
307 76.76.21.21
$ curl -sS -m 8 -o /dev/null -w '%{http_code} %{remote_ip}\n' https://api.supabase.com
404 2606:4700:440b::ac40:911a
```

Multiple IPv4/IPv6 addresses (including a `100.x` CGNAT address and IPv6 addresses)
indicate VPN/tunnel interfaces in addition to Wi-Fi/mobile data. `/etc/resolv.conf`
(written by the app) has three servers: `100.100.100.100`, `fd7a:115c:a1e0::53`,
`223.5.5.5`. Per-server resolution measured with Node (`dns.setServers`):

```
100.100.100.100 ok 76.76.21.21 268ms
223.5.5.5       ok 76.76.21.21 323ms
8.8.8.8         ok 76.76.21.21 249ms
```

`/proc/net/tcp`, `/proc/net/route`, `/sys/class/net` are denied to the app domain
(`Permission denied`), so interface names/state could not be read.

### What Android does to the process's scheduling class

**PASS (observed), interpretation PARTIAL.** The engine's process group
(`/apps/uid_10254/pid_9539` in the cgroup v2 path) was observed in *four different*
cgroup classes within ~8 minutes:

```
14:54  4:cpuset:/foreground        2:cpu:/foreground        nproc=6
14:58  4:cpuset:/foreground-boost  2:cpu:/foreground-boost  nproc=8
15:01  4:cpuset:/moderate          2:cpu:/background        nproc=8  (engine pid 9992)
15:01  4:cpuset:/top-app           2:cpu:/top-app           nproc=8  (tool subprocess)
15:02  4:cpuset:/moderate          2:cpu:/background        nproc=4  Cpus_allowed=0-1,4-5
15:02:48 onwards  /top-app /top-app                           nproc=8  Cpus_allowed=0-7
```

`/proc/9992/oom_score_adj` was `0` (foreground importance) while its CPU cgroup was
`/background` and only 4 CPUs (two little + two big cores) were allowed. So
Android/Samsung keeps re-classifying CPU/IO priority and CPU affinity at runtime
independently of the OOM score; long-running background work can be CPU-throttled even
while the process is not killable. Poll intervals must therefore be treated as
best-effort, not real-time.

## 2. Can the engine keep a long-lived inbound connection or poll while backgrounded?

### Inbound connection: not possible

**PASS.** The engine listens on loopback only (`--host 127.0.0.1`; `curl
http://127.0.0.1:3080/` → `401`). There is no inbound path from DirectWork/Supabase to
the phone without a tunnel. Dispatch must be **phone-initiated**: poll/claim over
outbound HTTPS.

### Outbound long-lived connection: works while the process runs

**PASS** (real device, foreground; see `.probe/net_hold*.log`):

- Idle TLS connection to `supabase.co:443` stayed open **90 s** with no traffic, then a
  `HEAD /` request was answered:

  ```
  0.6s TLS connected
  90.0s idle 90s reached, sending request
  90.1s data 315
  90.1s end
  90.1s closed
  ```

- A 300 s idle variant gave the same result: `300.0s idle 300s reached, sending
  request` → `300.2s data 315` → `300.2s end` (`.probe/net_hold_long.log`). Server-side
  idle timeouts still apply, so the client must reconnect on `close`/`error` regardless.

Timer accuracy while the process runs (**PASS**, `.probe/timer_drift.log`): a Node
`setInterval(5000)` drifted ≈ 3.4 ms per tick (123 ms cumulative after 175 s, 0.07 %) —
irrelevant for 15–60 s poll intervals.

### While screen off / app backgrounded

**NOT_TESTED.** The screen could not be locked or the app backgrounded from this
session (section 0). What the running system already proves is that the process is
subject to reclamation (cached-importance exits above) and dynamic CPU throttling
(section 1). The app's own guide describes best-effort survival only
(`en/11-faq.md:36-39`), and the DSH audit found that no DSH package observes Android
lifecycle, lock, or freeze events (`SESSION_RESUME_AUDIT.md`, "Android lock screen").
Nothing in the engine can react to Doze or freezer transitions; only the Flutter app
can.

### Process tree facts relevant to reclamation

**PASS (measured), kill semantics PARTIAL.** The engine (pid 9992) is a session and
process-group leader (`pgrp=9992 session=9992`) and its parent is the app process
(`ppid=9539`). A plain process-group kill of the app would therefore not hit the
engine group directly; Android reclaims by cgroup/uid/OOM score instead. Whether the
engine survives an app-process kill was not tested (would kill this session).

## 3. Practical no-Root design

Constraint that decides the split: the engine is a Node process inside a proot Linux
container. It cannot call Android APIs (no binder service access, `/system/bin`
denied, no `adb`). **Only the Flutter app can hold Android resources.** The plugin
therefore must be two halves.

### Flutter app half (Android APIs)

1. **Foreground service** with the persistent "engine running" notification while the
   local engine should stay online. This is the only Android mechanism that keeps a
   process running with a 15 s poll cadence; WorkManager's minimum periodic interval
   is 15 minutes, far too coarse for a 15–45 s heartbeat window.
2. **Battery-optimization exemption** (`REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` flow)
   and **Recents lock** guidance; expose their state in the UI (the app already logs
   "battery optimization off, data saver off, notifications on").
3. **Optional silent-audio / location protections** (already switchable in the app,
   off by default) for the "always online" profile.
4. **WorkManager watchdog (15 min)** + `AlarmManager` exact alarm for lease-expiry
   checks: if the engine process is gone, restart the engine and let it re-poll. This
   is exactly what the app already does after reclamation ("After full process
   reclamation, a local engine with saved launch options requests restart",
   `en/11-faq.md:36`) and what the `auto-continue` log shows in practice.
5. **Do not rely on `keepEngineInBackgroundDefault=false`** (diagnostics
   `performance.defaults`): the background-keep setting must be explicitly enabled
   and verified for the "online" profile.

### Ubuntu engine half (DSH plugin)

1. **Outbound-only poll loop** over HTTPS to DirectWork/Supabase (TLS keep-alive
   reused; reconnect with jittered exponential backoff on `close`/`error`).
2. **Poll cadence**: 15 s while a task is claimed/running (matches DirectWork's
   `worker_poll_pulse` freshness windows: write if older than 15 s, readiness view
   treats <45 s as `FRESH_CLAIM_POLL`); 30 s idle; 60 s when battery/temperature
   pressure is reported; exponential backoff 5 s → 300 s with jitter on failure,
   reset on success.
3. **Durable state outside the process**: Supabase rows (task claim, heartbeat,
   reports) plus DSH `storageDomain`/session JSONL. Never keep claim state in memory
   only.
4. **Wakeups inside the engine** use the DSH `schedule` service only as a secondary
   clock; it requires the Host to be running and delivers at most the latest missed
   occurrence after downtime (`docs/baseline/DSH-API-AUDIT.md` §6.3). The app's
   foreground service is the primary keep-alive.
5. **Restart hook**: on engine start, resume the DirectWork poll loop, re-arm goals
   explicitly (goals start disarmed after a restart), and resume the interrupted
   session with the "outcome unknown" warning already used by `auto-continue`.

## 4. Heartbeat content and retention

### What DirectWork already provides

**PASS** (repo SQL `docs/rd/native-scoped-data-auth/worker_poll_pulse.sql`):

- `directwork_auth_private.worker_poll_pulse(node text PRIMARY KEY, last_claim_poll_at
  timestamptz NOT NULL)` → **one row per node: latest heartbeat only**, by primary key.
- written at most once per 15 s, guarded by an advisory lock;
- the readiness view exposes `worker_claim_poll_state` = `FRESH_CLAIM_POLL` when
  `last_claim_poll_at > now() - 45 s`, else `STALE_CLAIM_POLL`, else `NOT_REPORTED`;
- node keys are restricted to `('DEBIAN','ODA','O87','MAC')` in the pulse table and
  `('ODA','O87','UL7','MAC','DEBIAN')` in `directwork_task_claim_batch`; any other node
  string raises `invalid node`.

**Finding for the captain:** a phone node must be assigned one of those existing node
keys (or the DB functions must be extended with explicit user confirmation). The
phone cannot invent a key like `PHONE-D`.

### Proposed heartbeat payload (bounded, no secrets)

```jsonc
{
  "deviceId": "sha256(androidId + appInstallSalt)[:16]", // stable, non-secret
  "node": "O87",                     // one of DirectWork's allowed node keys
  "online": true,
  "appVersion": "1.8.2+12110132",
  "engine": { "dsh": "0.2.2-rc.1", "node": "24.22.1", "runtime": "r15-…" },
  "capacity": { "slotsTotal": 2, "slotsBusy": 1, "slotsFree": 1, "memAvailMb": 3514 },
  "projects": [{ "id": "proj-…", "roundId": "round-…", "agentIds": ["agent-a","agent-b"] }],
  "lease": { "leaseId": "…", "expiresAt": "…" },
  "at": "2026-12-11T07:00:00Z"
}
```

Capacity is real: one engine already uses ≈ 1.13 GB RSS of 11.1 GB total (≈ 3.5 GB
available), and DirectWork caps a node at 4 slots (`consumer.go:29`, hard cap 4). A
2-slot default is the safe phone value.

### Retention

- Heartbeat: latest only (single row per node; `UPDATE` by primary key). **PASS** for
  the existing pulse table; our richer heartbeat should be stored the same way (one
  row per `(deviceId, node)`).
- Work reports: **max 5 per agent and per project** (charter outcome 7). DirectWork's
  `directwork_task_events` has no pruning (`supabase/migrations/…` only inserts), so
  the plugin must prune itself: keep the newest 5 rows for each
  `(projectId, agentId)` and each `projectId` (e.g. delete older rows in the same
  transaction that inserts a report, or a partial index + `limit 5` read model).

## 5. Restart / network-loss recovery

### What survives process death

**PASS** (files on this device): 35 session directories under `$DSH_HOME/sessions/`,
`$DSH_HOME/storages/{project_goal.json,workspace.json,session_projcache}`, the six
agent worktrees, and the Supabase/DirectWork rows. **Does not survive**: in-memory
agent state, goal activation (goals start `disarmed` on every session start), and the
outcome of in-flight tool calls.

### DSH's resume semantics

**PASS** (prior audit + engine log): resume *closes* the interrupted turn with
synthetic results (`TOOL_OUTCOME_UNKNOWN` / `TOOL_NOT_STARTED`) instead of continuing
it (`SESSION_RESUME_AUDIT.md` §2). The app's `auto-continue` then sends, verbatim from
the engine log:

```
继续。宿主在你上一轮运行期间重启了; 重启时未完成的工具调用已按「结果未知」收尾。
从中断处继续, 重试可能有副作用的操作前先核实外部状态。
(上一步工具「bash」可能未完成, 先确认状态再继续, 不要重复执行)
```

That is prompt-based recovery, not a transaction: duplicate side effects are avoided
only because the model is told to verify external state first. The DirectWork claim
must therefore be the authority for "was this work already done".

### Idempotent re-claim and duplicate execution

**PASS** (repo contracts):

- `directwork_task_claim_batch` transitions only rows `WHERE status='published'` with
  `FOR UPDATE SKIP LOCKED` and sets `status='claimed', claimed_by=node`; a second poll
  cannot claim the same row (`worker_poll_pulse.sql:12-22,38-70`).
- Deterministic round id `(projectId, seq)` makes a duplicate claim a no-op
  (`docs/baseline/PROJECT-GOAL-ARCHITECTURE.md` invariant 3).
- Stale claims are reaped by DB-clock windows: claimed with no checkpoint > 60 s →
  re-published; claimed/running with no progress for 15 min → `failed` `STALE`;
  older-generation rows → `failed` `ORPHANED` (`DIRECTWORK-AUDIT.md` §3.6).
- A `failed` work is only retried with a confirmed `exit_code > 0`; uncertain attempts
  are never re-run automatically (`DIRECTWORK-AUDIT.md` §3.3).
- Local DirectWork store marks `claimed`/`running` work `failed` on startup
  (`RecoverActiveAtStartup`), not "running twice" (`DIRECTWORK-AUDIT.md` §3.2).

Design rule for the phone: after restart, **re-read the task row first**; if it is
already `claimed`/`running` by this node, resume/report rather than re-execute; if it
is `failed` with `STALE`, decide with a human-visible rule whether to retry.

### Network loss

**PASS** (measured): TLS connections survive at least 90 s idle (300 s variant in
appendix), DNS works via all three configured servers, and timers drift < 0.1 %.
Reconnect must still be built: close → backoff → re-resolve → re-poll. The engine's
model-request retry (`dsh-llm-retry`, 6 retries, 10 s → 300 s, 20 % jitter in this
deployment) covers only model calls, not DirectWork polling.

## 6. Testable on ONE phone vs needs a second device

| Capability | One phone | Tag |
|---|---|---|
| Foreground intake (poll/claim while app visible) | yes | testable now |
| Heartbeat write/read, latest-only retention | yes | testable now (needs DirectWork credentials) |
| Auto-open conversation + Agent Teams on a claimed task | yes | testable now |
| Restart recovery (kill engine, reopen, reconcile claim) | yes | testable now |
| Single-node idempotency (same task polled twice) | yes | testable now |
| Background/locked intake | needs screen lock + user to clear phone-control state | NOT_TESTED |
| Live Supabase dispatch/heartbeat | no credentials on this device | NOT_TESTED |
| Two phones claiming the same task | needs a second phone | NOT_TESTED |
| Node-key uniqueness across phones | needs a second phone | NOT_TESTED |
| Heartbeat overwrite by two devices with the same node key | needs a second phone | NOT_TESTED |

**Explicitly not Android acceptance:** the network, timer, cgroup and process facts in
this document are real measurements of the running phone, but none of them is a
background-execution acceptance test. The background/locked case stays NOT_TESTED
until someone locks the screen while a job runs.

## 7. Findings the captain should act on

1. **Node-key whitelist is a hard blocker**: DirectWork's SQL rejects any node outside
   `ODA/O87/UL7/MAC/DEBIAN`. Assign the phone an existing key or get explicit user
   permission to extend the DB functions.
2. **Phone-control bridge is in an interrupted state** and must be cleared by the user
   before any Android-level verification (dumpsys, screen lock test) is possible.
3. **No DirectWork credentials on the phone** → live intake/heartbeat acceptance is
   blocked; only local contracts can be tested this round.
4. **Memory budget**: one engine ≈ 1.13 GB RSS; keep capacity at 1–2 slots, not 4.
5. **The app's `keepEngineInBackground` default is `false`**; the online profile must
   turn it on explicitly, together with battery-optimization exemption and the
   engine-running notification.

## Appendix — raw evidence

```
$ uname -a
Linux localhost 6.6.127-android15-8-p51d15ae-abogkiS9360ZHSFDZL1-4k #1 SMP PREEMPT Fri Dec  4 03:33:30 UTC 2026 aarch64 aarch64 aarch64 GNU/Linux

$ cat /proc/self/cgroup        # 14:54
5:freezer:/
4:cpuset:/foreground
3:cpuacct:/
2:cpu:/foreground
1:blkio:/high
0::/apps/uid_10254/pid_9539

$ cat /proc/9992/cgroup        # 15:01, engine process
5:freezer:/
4:cpuset:/moderate
3:cpuacct:/
2:cpu:/background
1:blkio:/low
0::/apps/uid_10254/pid_9539

$ nproc                       # 14:54 -> 6 ; 14:58 -> 8 ; 15:01 -> 8
$ grep MemTotal /proc/meminfo
MemTotal:       11379868 kB
$ grep VmRSS /proc/9992/status
VmRSS:	 1131900 kB
$ df -h /
/dev/block/dm-14  221G  196G   26G  89% /
```

Timer drift (`.probe/timer_drift.log`, Node `setInterval` 5 s):

```
tick 1  elapsed_ms 5003   drift_ms 3
tick 20 elapsed_ms 100068 drift_ms 68
tick 35 elapsed_ms 175123 drift_ms 123
tick 60 elapsed_ms 300200 drift_ms 200
```

Idle TLS hold (`.probe/net_hold.log`):

```
0.6s TLS connected
90.0s idle 90s reached, sending request
90.1s data 315
90.1s end
90.1s closed
```

Idle TLS hold, 300 s variant (`.probe/net_hold_long.log`):

```
0.6s TLS connected
300.0s idle 300s reached, sending request
300.2s data 315
300.2s end
300.2s closed
320.0s exit
```

Cgroup sampling over 2 minutes (`.probe/cgroup_sample.log`) showed the process group in
`/top-app` (`nproc=8`) while the UI was active, versus `/moderate` + `cpu:/background`
for the engine's own threads at 15:01.

App diagnostics process exits (`mcp__phone__diagnostics` section `summary`):

```
{"at":1796971286492,"reason":16,"status":0,"importance":100,"pssKb":0,"rssKb":627568}
{"at":1796963751795,"reason":10,"status":0,"importance":400,"pssKb":0,"rssKb":107272}
{"at":1796962903759,"reason":10,"status":0,"importance":125,"pssKb":0,"rssKb":543268}
{"at":1796934030545,"reason":10,"status":0,"importance":400,"pssKb":0,"rssKb":75988}
{"at":1796920299161,"reason":3,"status":0,"importance":400,"pssKb":0,"rssKb":91632}
{"at":1796908952592,"reason":13,"status":0,"importance":400,"pssKb":0,"rssKb":0}
```

(Android `ApplicationExitInfo` reasons: 3 = low memory, 10 = user requested,
13 = other, 16 = package updated; importance 400 = cached, 125 = foreground service,
100 = foreground.)
