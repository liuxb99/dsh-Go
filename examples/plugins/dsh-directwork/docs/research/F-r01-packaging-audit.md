# F-R01 — Packaging, install lifecycle and test-harness audit

Agent F (integration testing / productization) · branch `rd/f-product` · 2026-12-11

Scope: how `dsh-directwork` will be packaged, installed, updated, removed and
tested on DSH Go, with real commands run on this phone.

Evidence tags: **PASS** / **PARTIAL** / **FAIL** / **NOT_TESTED**, each followed by
the command (or file:line) that proves it.

Environment (all commands below run on this phone unless stated):

| Fact | Value | Evidence |
|---|---|---|
| DSH version | `0.2.2-rc.1` | `dsh --version` |
| Node / pnpm | `v24.22.1` / `11.28.5` | `node --version`, `pnpm --version` |
| dsh-go bridge | `dsh-go-bridge 0.4.0`, native protocol `v1` (v1.2 capabilities) | `/opt/dsh-go/dsh-go-bridge/package.json`; `kit/lib/bridge/limits.js` (`PROTOCOL = 1`) |
| App runtime manifest | `dshVersion 0.2.2-rc.1`, `dshGoBridge 0.4.0`, `pnpmVersion 11.28.5` | `/etc/dsh-app/runtime.json` |
| Live profile | `web` (`/root/.dsh/profiles/web`), 11 packages installed | `dsh plugin --profile web list` |

---

## 1. Native dsh-go plugin anatomy

### 1.1 What a plugin is on disk

A native plugin is an ordinary npm package directory with three required parts
(`/root/.dsh/skills/dsh-go-plugin/template/`):

```
package.json       # name/version/main + "dsh".bundle.patch + "dshGo" manifest
cordis.patch.yml   # one insert row: - id: <name> / name: <name>
lib/index.js       # export const name; export function apply(ctx) { ctx.inject(['dshGo'], ...) }
```

`package.json` from the template (`/root/.dsh/skills/dsh-go-plugin/template/package.json`):

```json
{
  "name": "local-my-plugin",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "main": "lib/index.js",
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } },
  "engines": { "dsh": ">=0.2.1-rc.2 <0.3.0-0" },
  "dshGo": { "v": 1, "title": { "zh": "我的插件", "en": "My plugin" }, "icon": "bolt", "wants": ["clipboard"], "contributes": { "composer.actions": [ ... ] } }
}
```

- **PASS** the plugin is both a Cordis host plugin (a profile bundle layer) and a
  declarative native-UI contributor: `dsh` + `dshGo` keys coexist in one
  `package.json`; `apply(ctx)` injects normal DSH services and `dshGo` in the same
  context (`/root/.dsh/profiles/web/node_modules/dsh-opencode-go/lib/index.js:8755`
  injects `['dshGo', 'opencodeGoUsage', ...]`; see also the template).
- **PASS** the app draws only the manifest + JSON views; plugin code runs in the
  Node engine (`SKILL.md` §intro, `template/lib/index.js:1-4`).

### 1.2 Install path: the convention is *not* a discovery path

The skill's convention is `$DSH_HOME/dsh-go/plugins/<name>/`, installed with
`dsh plugin --profile web add <dir>`. What actually makes the plugin load is the
**profile dependency link**, not the directory location:

- **PASS** the bridge discovers plugins from the running Cordis loader's enabled
  entries, resolves each entry's `package.json`, and parses `dshGo`
  (`/opt/dsh-go/dsh-go-bridge/lib/native/core.js:155-175`, `scan()`).
  `/opt/dsh-go/dsh-go-bridge/lib/index.js:277-292` builds the inventory from the
  same loader entries / client module graph.
- **PASS** therefore a directory that merely sits under
  `$DSH_HOME/dsh-go/plugins/` but is not a profile dependency never appears in the
  app. On this host `/root/.dsh/dsh-go/` is empty (`ls -la /root/.dsh/dsh-go/`),
  proving nothing is discovered from that path today.
- **PASS** after `dsh plugin add`, the profile package is a symlink to the source
  directory:
  `readlink -f /root/.dsh/profiles/f-audit/node_modules/local-my-plugin` →
  `/tmp/f-audit-plugin`. So the source directory **cannot be deleted** while
  installed (see §5).

### 1.3 `add` / `remove` / update / version behavior (real commands)

`dsh plugin` forwards its arguments to pnpm inside the profile directory
(`dsh plugin --help`), then `@deepseek-ai/dsh-plugin-manager` reconciles bundle
selection: every installed dependency that declares `dsh.bundle.patch` is appended
to `dsh.profile.bundles` automatically
(`/opt/dsh/node_modules/@deepseek-ai/dsh-plugin-manager/lib/index.js:500-535`).

**Install into an isolated scratch profile** (created by `dsh plugin` itself; the
live `web` profile was deliberately not mutated):

```sh
$ dsh plugin --profile f-audit add /tmp/f-audit-plugin
dsh: initialized profile f-audit at /root/.dsh/profiles/f-audit
Already up to date

dependencies:
+ local-my-plugin 0.1.0 <- ../../../../tmp/f-audit-plugin

Done in 514ms using pnpm v11.28.5
```

Resulting `/root/.dsh/profiles/f-audit/package.json`:

```json
{
  "dependencies": { "local-my-plugin": "link:/tmp/f-audit-plugin" },
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "local-my-plugin"] } }
}
```

- **PASS** `add` registers both the dependency and the bundle layer.
- **PASS** the layer is composed by the real DSH launcher:
  `dsh --profile f-audit --dump-config | grep -A2 local-my-plugin` →
  `# == local-my-plugin` / `- id: local-my-plugin` / `name: local-my-plugin`.
- **PASS** a package without `dsh.bundle` is a plain dependency, not a layer:
  `dsh plugin --profile f-audit add https://registry.npmmirror.com/is-number/-/is-number-7.0.0.tgz`
  → `+ is-number 7.0.0` plus
  `dsh: warning: is-number declares no dsh.bundle — installed as a plain dependency, not a profile layer`.

**Remove**:

```sh
$ dsh plugin --profile f-audit remove local-my-plugin
dependencies:
- local-my-plugin link:/tmp/f-audit-plugin
```

- **PASS** the dependency and the bundle entry are removed from `package.json`.
- **PARTIAL** the `node_modules` symlink is **left behind** after `remove`
  (`ls -la .../node_modules | grep local-my-plugin` still shows the link). It is
  pruned only by a later pnpm operation that rewrites the store.

**Update / version behavior**:

- **PASS (mechanism)** for `link:` installs the source directory is the installed
  code: editing it is the update; there is no version copy. For tarball/npm installs
  the version is pinned in the profile manifest
  (`"local-my-plugin": "file:/tmp/local-my-plugin-0.1.0.tgz"` after
  `npm pack` + `add /tmp/local-my-plugin-0.1.0.tgz`).
- **PASS (mechanism)** upgrades are ordinary pnpm args:
  `dsh plugin --profile <p> add <pkg>@<version>` / `update`; `dsh plugin --profile
  <p> list|why|install|remove` all work (`dsh plugin --help`).
- **PARTIAL** re-running `add` with the same spec does nothing ("Already up to
  date") and does **not** re-run bundle reconciliation. A dependency that exists
  but is not yet in `dsh.profile.bundles` stays inactive even after
  `dsh plugin --profile f-audit install` (verified: `--dump-config | grep -c
  f-incompat` → `0`). Activate by removing and re-adding, or by the plugin-manager
  UI/service.
- **PASS** engine-version compatibility is enforced before install:
  a copy with `"engines": {"dsh": ">=9.0.0"}` is refused:
  `dsh: installation rejected: Plugin local-f-incompat@0.1.0 is incompatible with dsh 0.2.2-rc.1 ... nothing was installed.` (exit 1).
- **PASS** exact-version exemption flow works:
  `dsh plugin --profile f-audit allow-version local-f-incompat@0.1.0 --dsh-version 0.2.2-rc.1 --accept-risk`
  → `dsh: allowed ...`; `dsh plugin --profile f-audit version-exemptions` →
  `{"local-f-incompat@0.1.0": ["0.2.2-rc.1"]}`.

**Live `web` profile** (read-only only, to avoid disturbing the running host):

- **PASS** `dsh plugin --profile web list` shows 11 packages including
  `dsh-project-goal@link:../../../workspace/dsh-project-goal` and
  `dsh-ssh-plugin@0.7.1`.
- **NOT_TESTED (by choice)** `dsh plugin --profile web add/remove` was not executed
  on the live profile: it mutates the running host's `package.json`/lockfile and
  could disturb this session. The identical code path
  (`runPluginCommand` → `runProfilePnpm`) was exercised in §1.3 on a scratch
  profile. Re-run on web during a maintenance window if the captain wants it.

### 1.4 The plugin checker on the template

```sh
$ node /root/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs /tmp/f-audit-plugin --load
local-my-plugin 0.1.0
  原生界面能显示（胶囊 1）
  已加载宿主半侧：1 项可用
[exit 0]
```

- **PASS** checker passes the untouched template, including `--load` (loads
  `apply()` in the kit's test host and checks handlers/views).
- **PASS** `--json` gives machine output (`"load":{"ok":true,...},"registered":1`).
- **PASS** the checker fails real manifest errors:
  id `Bad ID!` → `错误 /dshGo/contributes/composer.actions/0/id：id must match ...`, exit 1.
- **PARTIAL** warnings do not fail: a 13-character `label` produces
  `提示 ... exceeds 10 characters ... truncated` but exit 0. CI must decide whether
  warnings are acceptable.

---

## 2. What "shareable install link" can realistically mean

pnpm (and therefore `dsh plugin`) accepts: an npm package name, a local directory,
a local tarball, an http(s) tarball URL, `github:user/repo`, and git URLs
(`dsh plugin --help`; `/opt/dsh/node_modules/@deepseek-ai/dsh-plugin-manager/lib/index.js:714`).

Proven on this phone:

| Form | Result | Evidence |
|---|---|---|
| local dir | **PASS** | §1.3 `add /tmp/f-audit-plugin` |
| local `.tgz` | **PASS** | `npm pack` → `local-my-plugin-0.1.0.tgz` (967 B); `dsh plugin --profile f-audit add /tmp/local-my-plugin-0.1.0.tgz` → `+ local-my-plugin 0.1.0` |
| remote https tarball | **PASS** | `add https://registry.npmmirror.com/is-number/-/is-number-7.0.0.tgz` → downloaded and installed |
| `github:` spec | **PASS (existing install)** | live `web` profile has `"dsh-ssh-plugin": "github:dalld/dsh-ssh-plugin"`; lockfile resolves it to `https://codeload.github.com/dalld/dsh-ssh-plugin/tar.gz/154c4b9e...` |
| npm registry package name | **PARTIAL** | pnpm registry access works (is-number tarball + web profile packages), but `dsh-directwork` is not published; publishing is unproven |
| zip file | **FAIL (not a pnpm input)** | pnpm consumes `.tgz`, not `.zip`; a zip would need unpack + `add ./dir` |

**Recommendation: GitHub Release tarball URL, with `github:<org>/<repo>` as the
convenience form.**

- One artifact per version: `dsh-directwork-<version>.tgz` attached to a GitHub
  release; install with
  `dsh plugin --profile web add https://github.com/<org>/<repo>/releases/download/v<version>/dsh-directwork-<version>.tgz`.
- Why it fits a native plugin: the phone installs a pinned, reproducible artifact;
  updates are the same command with a new version; no npm publish or account
  required; `gh` is authenticated on this phone
  (`gh auth status` → `Logged in to github.com account liuxb99`), so the release can
  be produced from here.
- Caveat: the exact GitHub release URL was not exercised (no published repo); the
  tarball-URL fetch path was (is-number) and the GitHub-hosted tarball path was
  (dsh-ssh-plugin lockfile).
- If a registry publish is preferred later, `dsh plugin --profile web add <pkg>`
  needs no changes; only the spec string differs.

---

## 3. Test harness

### 3.1 Unit tests (`node --test` + the kit's fake host)

`kit/lib/testing.js` exports `createTestHost({ dir })`, a zero-dependency stand-in
for DSH + the dsh-go bridge. A two-test suite against the template plugin:

```js
import { createTestHost } from '/root/.dsh/skills/dsh-go-plugin/kit/lib/testing.js'
import { apply } from '../lib/index.js'
const host = createTestHost({ dir: new URL('..', import.meta.url).pathname })
apply(host.ctx)
const result = await host.invoke('paste-quote', { context: { clipboard: 'one\ntwo' } })
```

```sh
$ cd /tmp/f-audit-plugin && node --test
✔ paste-quote quotes clipboard text (5.6ms)
✔ paste-quote toasts on empty clipboard (1.2ms)
ℹ tests 2   ℹ pass 2   ℹ fail 0
[exit 0]
```

- **PASS** unit tests run headless on this phone with no DSH process and no app.
- **PASS (finding)** the test host normalizes effects like the real bridge:
  `{ toast: 'x' }` comes back as `{ type: 'toast', text: 'x' }`; assertions must
  match the normalized shape (`host.invoke(...)` output inspected directly).
- `node --test test/` fails with `ERR_UNSUPPORTED_DIR_IMPORT` on Node 24; use
  `node --test` (auto-discovery) or explicit file globs.

### 3.2 Plugin checker

Covered in §1.4: **PASS** on template, **PASS** on error detection, **PARTIAL** on
warnings. This is the fastest gate and should run in CI on every change.

### 3.3 Headless DSH host tests

- **PASS (host boots)** `dsh --profile headless --help` prints the real headless
  app help.
- **FAIL (model-backed run)** `dsh --profile headless "Reply with exactly: OK"` →
  `dsh: MISSING_CREDENTIAL: llm-deepseek: no API key for provider route
  "deepseek-official"` (exit 1). The `headless` profile has no provider
  credentials; the `web` profile's credentials are not shared.
- **PARTIAL** a plugin can be composed into a profile without a model:
  `dsh --profile f-audit --dump-config` (§1.3). A true headless E2E needs the API
  key configured in the headless profile (or exported in the environment) first.

### 3.4 Real-phone install test

- **PASS (isolated)** install/remove/dump on a scratch profile created by
  `dsh plugin` itself (§1.3).
- **NOT_TESTED (live)** installing into the live `web` profile and observing the
  capsule in the app UI. This is the real acceptance test and is feasible on this
  phone (`mcp__phone__*` tools are available to read the screen), but it mutates
  the running host and should be scheduled, not done from a research audit.
- **PASS (UI observation channel)** the dsh-go app screen can be read/driven with
  `mcp__phone__screen` / `mcp__phone__run`.

---

## 4. E2E acceptance matrix for the 9 required outcomes

Legend: ✅ can run on this phone · ⚠️ partial/simulated only · ❌ needs another
device or external service.

| # | Required outcome | This phone? | What can run now | Blocker / needs |
|---|---|---|---|---|
| 1 | ChatGPT/小豆/Codex/Hermes dispatch NL tasks through DirectWork to online DSH Go | ⚠️ | Local `directwork-node` can be built (`go` present) and a task POSTed with curl; the DSH side can be exercised against it | **External dispatcher** (ChatGPT/小豆/Codex/Hermes) + DirectWork service; the dispatcher side cannot run here |
| 2 | DSH Go auto-claims, auto-opens conversation, auto-starts Agent Teams | ✅ | Install plugin in `web` profile, submit a local task, observe the app via `mcp__phone__*`; Agent Teams API exists (`ctx.agentTeams`) | Needs the plugin implemented; UI observation is manual/agent-driven, not a unit test |
| 3 | Multiple phones on different GitHub projects concurrently | ❌ | Two DSH profiles on one phone could simulate two workers, but not real devices | **Second phone**; also Supabase node allow-list/4-slot limit (baseline DirectWork audit R6) |
| 4 | Free models keep R&D going autonomously | ✅ | Model selection is phone-local (`ctx.llm.listModels`, `agent.model.select`); run rounds with a configured free route | Needs free-model allowlist implemented; no paid fallback |
| 5 | Progress, tests and GitHub results reported back automatically | ⚠️ | `gh` is authenticated (`gh auth status`), DirectWork report endpoints are readable; a plugin can push results | Needs DirectWork reachable + plugin implementation; GitHub push needs a repo remote (none in this worktree) |
| 6 | Restart of phone or DSH Go recovers unfinished tasks | ✅ | Kill/restart the engine or app and observe recovery; durable state via `ctx.storageDomain` | Needs plugin implemented; restarting the engine kills this session, so test from a separate session |
| 7 | Supabase heartbeat keeps only latest row; max 5 reports per agent/project | ❌ | Row logic can be unit-tested offline; SQL can be reviewed | **Supabase credentials + external DB**; production data must not be touched |
| 8 | Existing DirectWork production service not affected | ❌ | Read-only audit only | **Production access is forbidden** without explicit user request; verify by not deploying |
| 9 | Shareable, installable plugin delivered | ✅ (install mechanism) / ⚠️ (share link) | Tarball/URL install proven (§2); release can be produced with `gh` | Needs a published GitHub repo/release (this worktree has no git remote) |

Notes for the E2E harness:

- Outcomes 1, 3, 7, 8 cannot be accepted on a single phone. The charter already
  says real multi-device acceptance is `NOT_TESTED` without another device; add
  the external dispatcher and Supabase to that list.
- Outcomes 2, 4, 6, 9 are testable here and should be scripted into the first
  real-phone acceptance run.
- Outcome 5 is testable only with a live DirectWork endpoint and a GitHub remote.

---

## 5. Risks

| # | Risk | Evidence | Severity / mitigation |
|---|---|---|---|
| R1 | `lib/` changes need an engine restart | `SKILL.md` step 7; bridge `core.js` only re-reads `package.json` by mtime (`#manifest`), plugin code is loaded once through the Cordis loader; no watcher in `/opt/dsh-go/dsh-go-bridge/lib/native/core.js` | Medium. Document it; expose "restart engine" in the plugin UI; manifest changes are hot |
| R2 | Deleting the plugin directory while installed | `rm -rf /tmp/f-dangling` then `dsh --profile f-audit --dump-config` → `dsh: skipping profile bundle "local-f-dangling": ... cannot resolve` (boot continues); a later `dsh plugin add` **crashed** in `reconcile` with `cannot resolve profile bundle "local-f-dangling"` | High. Never delete before `dsh plugin remove`; recovery is `dsh plugin --profile <p> remove <name>` |
| R3 | Stale `node_modules` symlinks after `remove` | observed after both `remove` runs | Low. Harmless until pruned; do not reuse the name with a different directory |
| R4 | Version pinning / silent upgrades | `link:` deps float with the source dir; tarball deps pinned in profile manifest; `engines.dsh` preflight rejects incompatible versions; exemptions are exact `pkg@version` + DSH version | Medium. Ship tarballs with exact versions and keep `engines.dsh` accurate |
| R5 | DSH version compatibility | runtime `0.2.2-rc.1`; template engine range `>=0.2.1-rc.2 <0.3.0-0`; bridge protocol v1 vs app `minApp` | Medium. Pin the range; re-run the checker and this audit on each DSH upgrade |
| R6 | Editing the live profile while the engine runs | `dsh plugin` writes `package.json` + lockfile under a file lock; the running engine keeps its boot config | Medium. Install during a maintenance window; restart engine after install |
| R7 | Registry availability | web profile points at npmmirror with npmjs fallback (`/etc/dsh-app/dsh-web.patch.yml:9-13`) | Low. Prefer tarball URLs for determinism |
| R8 | Supply-chain policy gate | `✓ Lockfile passes supply-chain policies` on every pnpm run | Low. Keep the lockfile committed and reviewed |
| R9 | Plugin code runs with full engine privileges | native plugin is a normal Cordis host plugin (`apply(ctx)` can inject any service) | High. Review third-party plugins before install; no sandbox on this proot host |

---

## 6. Productization recommendations (for the captain)

1. Package `dsh-directwork` as a normal npm-layout native plugin with
   `dsh.bundle.patch`, `dshGo`, `engines.dsh`, and a `test` script.
2. Ship **GitHub Release `.tgz` artifacts**; document the one-line
   `dsh plugin --profile web add <tarball-url>` install and the
   `dsh plugin --profile web remove dsh-directwork` uninstall (remove first, then
   delete the directory).
3. CI gates: `node --test`, `node kit/bin/check.mjs <dir> --load`, and a
   `dsh --profile <scratch> add ./ && dsh --profile <scratch> --dump-config`
   composition check.
4. First real-phone acceptance run should cover outcomes 2, 4, 6, 9; outcomes
   1/3/5/7/8 stay blocked on external dispatcher, second phone, live DirectWork,
   Supabase, and production access respectively.
5. Never delete `$DSH_HOME/dsh-go/plugins/<name>` while installed (R2), and
   restart the engine after `lib/` changes (R1).
