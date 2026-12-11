# Collision notice and work partition

Two DSH work lines are active on this checkout at the same time. Neither Lead
owns the other's processes, so we partition by path and branch instead of
fighting over the same files.

| Line | Worktrees | Branches | Owner |
|---|---|---|---|
| original line | `/root/workspace/dsh-directwork-wt/<agent>` | `rd/<topic>` | the other active DSH session (`.agent-teams/dsh-directwork-rd`) |
| r2 line | `/root/workspace/dsh-directwork-r2-wt/<agent>` | `r2/<topic>` | this session's team `dsh-directwork-r2` |

Rules:

- The r2 line never writes in `dsh-directwork-wt/` or on `rd/*` branches.
- The r2 line does not modify this checkout's `main` beyond docs it owns
  (`docs/INTEGRATION-LOG.md`, this notice) and its own merges.
- `main` is the shared integration line. Always merge with `--no-ff` and re-run
  tests; never discard the other line's content on a conflict.
- Uncommitted files in a shared worktree belong to whoever is running there.
  Do not `git checkout --` or clean them.

Observed evidence: in `dsh-directwork-wt/agent-f` a second session wrote
`lib/index.js`, `lib/ui.js`, `test/`, `scripts/check.sh`, `scripts/release.sh`
while the r2 agent committed `src/`-layout files on the same branch
(`rd/f-product` tips `a99fe5e`, `1adb7f4`, `84c8750`). The r2 line moved to
`dsh-directwork-r2-wt/agent-f` on `r2/f-product`.
