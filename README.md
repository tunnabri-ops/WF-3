# WF-3

**Run a fleet of coding agents in parallel — each in its own git worktree —
then compare their diffs and merge the winner.**

Five agents in one checkout overwrite each other. Five agents in five
worktrees do not. WF-3 is a small, zero-dependency Node.js tool that gives
every task its own branch and isolated working copy, runs your existing CLI
agents there side by side, scores the results against your test command, and
helps you land the best one.

It ships no model and needs no API key: an "agent" is any shell command you
already use — Claude Code, Codex, opencode, Aider, or a plain script.

Inspired by [stablyai/orca](https://github.com/stablyai/orca).

## Quick start

Requires Node.js 18+ and git. No install step, no dependencies.

```bash
git clone https://github.com/tunnabri-ops/WF-3.git
cd WF-3
node src/cli.js demo        # throwaway repo, three fake agents, one winner
```

Use it on your own repository:

```bash
cd /path/to/your/repo
node /path/to/WF-3/src/cli.js init

# Race three agents on the same prompt
node /path/to/WF-3/src/cli.js race "Fix the login bug" \
  --prompt "Login fails when the password contains a space. Find and fix it." \
  --agent claude='claude -p "$WF3_PROMPT"' \
  --agent codex='codex exec "$WF3_PROMPT"' \
  --agent opencode='opencode run "$WF3_PROMPT"' \
  --test 'npm test'

node /path/to/WF-3/src/cli.js run-all        # agents run in parallel
node /path/to/WF-3/src/cli.js test t1        # run the test command per worktree
node /path/to/WF-3/src/cli.js compare        # ranked candidates, score breakdown
node /path/to/WF-3/src/cli.js diff t2        # read the winning diff
node /path/to/WF-3/src/cli.js commit t2
node /path/to/WF-3/src/cli.js merge t2       # land it in your main checkout
node /path/to/WF-3/src/cli.js prune          # remove finished worktrees
```

Tip: alias it once — `alias wf3='node /path/to/WF-3/src/cli.js'` — and every
command below reads as `wf3 …`. Add `--repo <path>` to work on a repository
from anywhere.

## How it works

- **One worktree per task.** `wf3 add` / `wf3 race` create a branch
  `wf3/<slug>-<id>` and a worktree in a sibling folder
  (`<repo>.wf3/<slug>-<id>`), branched from `HEAD` or any `--base` ref.
  Fleet state lives in `.wf3/fleet.json` inside your repo and is kept out of
  `git status` via `.git/info/exclude` — your tracked `.gitignore` is never
  touched.
- **Agents are shell commands.** They run inside their worktree and receive
  `WF3_TASK_ID`, `WF3_TITLE`, `WF3_PROMPT`, `WF3_PROMPT_FILE` (a Markdown
  file with the full prompt), `WF3_BRANCH`, `WF3_WORKTREE` and `WF3_REPO`.
  Output is captured to `.wf3/logs/<id>.log`; exit code and duration are
  recorded. Runs time out after 30 minutes by default.
- **Parallel with dependencies.** `wf3 run-all --concurrency 4` runs every
  ready task at once. A task added with `--after t1` waits until `t1`
  finishes; blocked tasks are reported with what they are waiting on.
- **Compare honestly.** `wf3 compare` scores each candidate out of 100 with
  a printed breakdown: tests pass +30 / fail −30, churn and file-count
  penalties, −20 for producing no changes, −15 for a non-zero agent exit.
  The score is a sorting aid, not a verdict — read the diff.
- **Land the winner safely.** `wf3 commit`, `wf3 patch` (export a patch
  file), and `wf3 merge` (refuses a dirty main checkout or uncommitted
  worktree; a conflicting merge is aborted, never left half-done).
  `wf3 discard` removes a loser's worktree and branch; `wf3 prune` cleans
  up merged/discarded worktrees.

## Commands

| Command | What it does |
| --- | --- |
| `wf3 init` | Set up `.wf3` state in the repository |
| `wf3 add <title> --agent <cmd>` | One task, one worktree (`--prompt`, `--name`, `--base`, `--after`, `--test`) |
| `wf3 race <title> --agent name=cmd …` | Same prompt, several agents, separate worktrees |
| `wf3 list` | Tasks, status, change counts, notes |
| `wf3 run <id>` / `wf3 run-all` | Run one agent / every ready task in parallel |
| `wf3 test <id> [cmd]` | Run a test command inside a worktree |
| `wf3 compare [id …]` | Rank candidates with a score breakdown |
| `wf3 diff <id>` | Full diff against the base, untracked files included |
| `wf3 note <id> <text>` | Attach a review note |
| `wf3 commit <id> [msg]` | Commit everything in the worktree |
| `wf3 patch <id> [--out f]` | Export the committed change as a patch |
| `wf3 merge <id>` | Merge a committed winner into the main checkout |
| `wf3 discard <id>` / `wf3 prune` | Remove a worktree + branch / clean up finished ones |
| `wf3 serve [--port n]` | Local web studio |
| `wf3 demo` | Throwaway repo, three fake agents, one winner |
| `wf3 mcp` | MCP stdio server for coding agents |

## Web studio

```bash
wf3 serve            # http://127.0.0.1:4173/
```

Task board with run/test/diff/note/commit/merge/discard actions, a compare
table, and race/add forms. It binds to `127.0.0.1` only. If you set
`WF3_TOKEN`, write requests must send it as the `x-wf3-token` header.

## MCP server

Coding agents can drive the fleet themselves:

```json
{
  "mcpServers": {
    "wf-3": {
      "command": "node",
      "args": ["/path/to/WF-3/src/mcp.js"],
      "env": { "WF3_REPO": "/path/to/your/repo" }
    }
  }
}
```

Tools: `fleet_list`, `fleet_add`, `fleet_race`, `fleet_run`,
`fleet_compare`, `fleet_diff`, `fleet_note`. There is also a
[SKILL.md](SKILL.md) describing the workflow for agent harnesses that read
skill files.

## Examples

- [`examples/agents.json`](examples/agents.json) — agent command presets for
  Claude Code, Codex and opencode.
- [`examples/demo-agent.js`](examples/demo-agent.js) — a stand-in agent for
  trying the fleet without a real coding agent.

## Limits, stated plainly

- WF-3 is a local CLI, web studio and MCP server — not a desktop IDE. There
  is no embedded editor, terminal multiplexer, browser, phone app, SSH or
  cloud runtime; agents run on your machine, in your shell.
- It does not provide, bundle or pay for any model. Agent commands run with
  your credentials and your subscriptions, exactly as if you typed them.
- Worktrees share one `.git` directory, so they isolate files and branches,
  not CPU, ports or databases. Two agents starting a dev server on the same
  port will still collide.
- Dependencies are not installed per worktree and `.env` files are not
  copied; if your project needs them, add that to the agent command or a
  setup script.
- The compare score is a heuristic. Passing tests and a small diff usually
  win, but only reading the diff tells you the change is right.
- Merging is a plain `git merge --no-ff`. Conflicts abort the merge so you
  can resolve them deliberately in the worktree.

## Tests

```bash
npm test
```

The suite builds real temporary git repositories and covers worktree
isolation, racing, parallel runs with dependencies, test recording, scoring,
diffs with untracked files, commit/patch/merge, dirty-checkout refusal,
discard/prune, the web API (including the token guard), the MCP protocol,
and the end-to-end demo.

## License

MIT
