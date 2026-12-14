# WF-3 — agent worktree fleet

Use this skill when several coding agents (or several attempts by one agent)
should work on the same repository without overwriting each other, or when
the same prompt should be raced across agents and the best result merged.

## Core idea

Every task gets its own git branch (`wf3/<slug>-<id>`) and isolated worktree
beside the repository. Agents are plain shell commands run inside their
worktree with `WF3_PROMPT`, `WF3_PROMPT_FILE`, `WF3_TASK_ID`, `WF3_BRANCH`,
`WF3_WORKTREE` and `WF3_REPO` in the environment. Fleet state is in
`.wf3/fleet.json`; never edit it by hand — use the CLI or MCP tools.

## Workflow

1. `wf3 init` once per repository (needs at least one commit).
2. Create work:
   - Race: `wf3 race "<title>" --prompt "<job>" --agent name='<cmd>' … --test '<test cmd>'`
   - Single task: `wf3 add "<title>" --agent '<cmd>' --prompt "<job>"`
   - Dependent task: add `--after <task-id>`; it runs only after that task
     finishes successfully.
3. `wf3 run-all --concurrency 3` runs every ready task in parallel and
   reports blocked ones.
4. `wf3 test <id>` runs the task's test command in its worktree.
5. `wf3 compare` ranks candidates (tests, churn, file count) with a score
   breakdown. Treat the score as a sorting aid; always read `wf3 diff <id>`
   before choosing.
6. Land the winner: `wf3 commit <id>` then `wf3 merge <id>` (or
   `wf3 patch <id> --out change.patch`). Merge refuses dirty checkouts and
   aborts on conflict.
7. Clean up: `wf3 discard <id>` for losers, `wf3 prune` for finished
   worktrees. Leave review notes with `wf3 note <id> "<text>"`.

## MCP tools

`fleet_list`, `fleet_add`, `fleet_race`, `fleet_run`, `fleet_compare`,
`fleet_diff`, `fleet_note` — start the server with `wf3 mcp` or
`node src/mcp.js` and set `WF3_REPO` to the target repository.

## Guardrails

- Agent commands run with the user's own credentials and subscriptions.
  Never put secrets in prompts, titles or notes; they are stored in
  `.wf3/fleet.json` and prompt files.
- Worktrees isolate files, not ports, CPU or databases.
- Do not merge a candidate you have not diffed, whatever its score.
- `wf3 discard` deletes the worktree and its branch permanently.
