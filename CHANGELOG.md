# Changelog

## 1.0.0 — 2026-12-14

- First release.
- Task worktrees: every task gets its own branch (`wf3/<slug>-<id>`) and
  isolated git worktree beside the repository, with fleet state in
  `.wf3/fleet.json` (kept out of git status via `info/exclude`).
- Race mode: one prompt, several agent commands, separate worktrees.
- Parallel runner with a concurrency limit and task dependencies
  (`--after`), blocked tasks reported instead of silently skipped.
- Per-task test command, candidate comparison with a transparent score
  breakdown (tests, churn, file count, empty diffs).
- Review flow: full diff including untracked files, review notes, commit,
  patch export, merge-the-winner with dirty-checkout and conflict guards,
  discard and prune.
- Local web studio (task board, compare table, race/add forms, diff view)
  bound to 127.0.0.1, with an optional `WF3_TOKEN` guard on writes.
- MCP stdio server with 7 tools for coding agents.
- `wf3 demo` builds a throwaway repository and races three fake agents.
