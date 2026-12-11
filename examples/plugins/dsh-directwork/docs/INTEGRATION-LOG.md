# Integration log

Lead-owned record of merges into `main`, tests run, and concurrent-writer notes.

## 2026-12-11

| Time | Action | Evidence |
|---|---|---|
| 15:0x | Merged `rd/e-longtask` (`9f70070`) into `main` | `git merge --no-ff rd/e-longtask` |
| 15:0x | Merged `rd/c-session` (`4c7e337`) into `main` | `git merge --no-ff rd/c-session` |
| 15:1x | Ran merged tests on `main` | `node --test tests/longtask/*.test.mjs tests/session/*.test.mjs` → 55 pass / 0 fail |

## Concurrent-writer observation

`main` received two commits that this Lead did not make:

- `59a2856` docs: integration contract v1
- `9a03898` docs: lead decisions R02

Another DSH work line is apparently still active on the same checkout
(`.agent-teams/dsh-directwork-rd` was touched at 15:05). I do not own its
processes and will not kill them. Mitigation: my agents write only in their own
worktrees; I merge with `--no-ff` and re-run tests after every merge; a merge
conflict is resolved by re-reading the file, never by discarding the other
writer's content.

The content of `docs/DECISIONS.md` is useful input but is not authority for my
team until verified against real code/tests.

## 2026-12-11 17:0x — R06 wave integration (Lead)

| Action | Evidence |
|---|---|
| Merged `rd/e-longtask` (`64395a0`) | `merge(r06-e)`; `node --test tests/longtask/*.test.mjs` → 44 pass / 0 fail |
| Merged `rd/f-product` (`ddc2514`) | `merge(r06-f)`; `npm test` → 17 pass; plugin checker exit 0 |
| Merged `rd/a-native` (`35975b4`) | `merge(r06-a)`; `tests/session/*.test.mjs` → 28 pass / 0 fail |
| Merged `rd/b-directwork` (`6b8520a`) | `merge(r06-b)`; modules kept as `.cjs` because the package is ESM |
| Merged `rd/d-android` (`eb9184e`) | `merge(r06-d)`; android unit tests → 40 pass / 0 fail |
| Fixed harness manifest expectation (`lib/index.js`, `check`, `e2e`) | `ffcd4e8` |
| Fixed B module format (`.js` CJS → `.cjs` + require path) | `3cf3542` |
| Full verification on `main` | 47 unit/integration + 103 harness/session/longtask/android pass / 0 fail |
| E2E harness, both drivers | 6/6 tasks PASS (`test/e2e/reports/e2e-both.json`) |
| Pushed integrated package | `liuxb99/dsh-Go` `feat/dsh-directwork-plugin` `07b1e712c` |

Open: t3 (orchestrator) in flight; Supabase production leg BLOCKED (see `docs/rounds/r06-b-directwork-access.md` §5).

## 2026-12-11 17:2x — R07-C last mile (real, no Supabase)

Merged `rd/c-session` (`ba71a63`). Real run on this phone: Go `directwork-node`
(:8787, throwaway data) → two natural-language Works submitted with B's real
client → DSH headless engine executed each Work → A's `openWorkSession` created
real sessions with the free model → results written back → Work 2 claimed 6.5 ms
after Work 1 → graceful stop. Sessions verified on disk:
`ecacdaf1-3a8b-4935-847f-a85c3548b2e3`, `b8d4320a-6e51-4b4f-9566-4e42af1f72d9`.
Evidence: `docs/rounds/r07-c-last-mile.md`, `evidence-r07-c-last-mile.json`.
Supabase production queue: BLOCKED (node key + PostgREST key).
