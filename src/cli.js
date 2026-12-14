#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Fleet } = require('./fleet');
const { createServer } = require('./server');

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        if (flags[key] === undefined) flags[key] = next;
        else flags[key] = [].concat(flags[key], next);
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function asList(value) {
  if (value === undefined) return [];
  return [].concat(value).flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter(Boolean);
}

const HELP = `WF-3 — run a fleet of coding agents, each in its own git worktree.

Usage: wf3 [--repo <path>] <command> [options]

Commands:
  init                          Set up .wf3 state in the repository
  add <title> --agent <cmd>     Create a task worktree + branch
      [--prompt <text>] [--name <agent-name>] [--base <ref>]
      [--after <task-id>] [--test <cmd>]
  race <title> --agent name=cmd [--agent name=cmd ...]
      [--prompt <text>] [--test <cmd>] [--base <ref>]
                                Same prompt, several agents, separate worktrees
  list                          Show tasks, status and change counts
  run <task-id>                 Run one task's agent command in its worktree
  run-all [--concurrency <n>]   Run every ready task (dependencies respected)
  test <task-id> [command]      Run a test command inside a worktree
  compare [task-id ...]         Rank candidates with a score breakdown
  diff <task-id>                Print the task's diff against its base
  note <task-id> <text>         Attach a review note
  commit <task-id> [message]    Commit everything in the worktree
  patch <task-id> [--out <f>]   Export the committed change as a patch
  merge <task-id>               Merge a committed winner into the main checkout
  discard <task-id>             Remove the worktree and its branch
  prune                         Remove worktrees of merged/discarded tasks
  serve [--port <n>]            Local web studio (127.0.0.1; WF3_TOKEN guards writes)
  demo                          Build a throwaway repo and race three fake agents
  mcp                           Start the MCP stdio server for this repository

Agent commands run through your shell inside the worktree and receive
WF3_TASK_ID, WF3_TITLE, WF3_PROMPT, WF3_PROMPT_FILE, WF3_BRANCH,
WF3_WORKTREE and WF3_REPO. Any CLI agent works, for example:
  wf3 race "Fix the login bug" \\
    --agent claude='claude -p "$WF3_PROMPT"' \\
    --agent codex='codex exec "$WF3_PROMPT"' \\
    --test 'npm test'
`;

function printTasks(tasks) {
  if (!tasks.length) {
    console.log('No tasks yet. Add one with: wf3 add "<title>" --agent "<command>"');
    return;
  }
  for (const t of tasks) {
    const ins = t.inspection || {};
    const test = t.test ? (t.test.code === 0 ? 'tests ✓' : 'tests ✗') : 'tests –';
    console.log(
      `${t.id.padEnd(5)} ${t.status.padEnd(10)} ${(t.agentName || '-').padEnd(12)} ` +
      `${String(ins.changedFiles ?? 0).padStart(3)} files  +${ins.insertions ?? 0}/-${ins.deletions ?? 0}  ${test}  ${t.title}`,
    );
    console.log(`      ${t.branch}  ${t.worktree}${ins.exists === false ? '  (worktree removed)' : ''}`);
    for (const note of t.notes || []) console.log(`      note: ${note.text}`);
  }
}

function printCompare(rows) {
  if (!rows.length) {
    console.log('Nothing to compare yet — run some tasks first.');
    return;
  }
  for (const row of rows) {
    console.log(
      `${row.id.padEnd(5)} score ${String(row.score).padStart(3)}  ${(row.agentName || '-').padEnd(12)} ` +
      `${row.changedFiles} files +${row.insertions}/-${row.deletions}  ` +
      `tests ${row.testCode === null ? '–' : row.testCode === 0 ? '✓' : '✗'}  ${row.title}`,
    );
    console.log(`      ${row.scoreParts.map((p) => `${p.label} ${p.points >= 0 ? '+' : ''}${p.points}`).join(' · ')}`);
  }
  console.log(`\nWinner so far: ${rows[0].id}. Review with "wf3 diff ${rows[0].id}", then commit and merge it.`);
}

function git(cwd, args) {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

async function demo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wf3-demo-'));
  const repo = path.join(root, 'app');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'math.js'), 'module.exports = { add: (a, b) => a - b };\n');
  fs.writeFileSync(
    path.join(repo, 'test.js'),
    "const { add } = require('./math');\nif (add(2, 3) !== 5) { console.error('add is broken'); process.exit(1); }\nconsole.log('ok');\n",
  );
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'demo@wf3.local']);
  git(repo, ['config', 'user.name', 'WF-3 Demo']);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'initial commit with a broken add()']);

  const agents = {
    careful: "module.exports = { add: (a, b) => a + b };\n",
    sloppy: 'module.exports = { add: (a, b) => a * b };\n',
    verbose: '// add two numbers together and return the result\n'.repeat(40) +
      'module.exports = { add: (a, b) => a + b };\n',
  };
  const specs = Object.entries(agents).map(([name, code]) => {
    const script = path.join(root, `${name}.js`);
    fs.writeFileSync(script, `require('node:fs').writeFileSync('math.js', ${JSON.stringify(code)});\n`);
    return { name, command: `node ${JSON.stringify(script)}` };
  });

  const fleet = new Fleet(repo);
  fleet.init();
  const tasks = fleet.race({
    title: 'Fix add()',
    prompt: 'math.js add() subtracts instead of adding. Fix it.',
    agents: specs,
    testCommand: 'node test.js',
  });
  console.log(`Demo repository: ${repo}`);
  console.log(`Racing ${tasks.length} agents on "Fix add()", each in its own worktree…\n`);
  await fleet.runAll({ concurrency: 3 });
  for (const task of tasks) await fleet.testTask(task.id);
  printCompare(fleet.compare());
  console.log('\nThe demo repo is left in place so you can inspect the worktrees.');
  console.log(`Try: node ${path.join(__dirname, 'cli.js')} --repo ${repo} list`);
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const command = positional[0];
  if (!command || command === 'help' || flags.help) {
    console.log(HELP);
    return;
  }
  if (command === 'demo') return demo();

  const fleet = new Fleet(flags.repo || process.cwd());
  if (command === 'mcp') {
    process.env.WF3_REPO = fleet.repo;
    require('./mcp');
    return;
  }
  fleet.init();

  switch (command) {
    case 'init':
      console.log(`WF-3 ready in ${fleet.repo} (state: .wf3/fleet.json, worktrees: ${fleet.worktreeRoot()})`);
      break;
    case 'add': {
      const task = fleet.addTask({
        title: positional.slice(1).join(' '),
        prompt: flags.prompt || '',
        agent: flags.agent || '',
        agentName: flags.name || '',
        base: flags.base || 'HEAD',
        dependsOn: asList(flags.after),
        testCommand: flags.test || '',
      });
      console.log(`${task.id} created: ${task.branch}\n  worktree: ${task.worktree}\n  run it:   wf3 run ${task.id}`);
      break;
    }
    case 'race': {
      const agents = asList(flags.agent).map((spec) => {
        const eq = spec.indexOf('=');
        return eq > 0
          ? { name: spec.slice(0, eq), command: spec.slice(eq + 1) }
          : { name: '', command: spec };
      });
      const tasks = fleet.race({
        title: positional.slice(1).join(' '),
        prompt: flags.prompt || '',
        agents,
        base: flags.base || 'HEAD',
        testCommand: flags.test || '',
      });
      for (const t of tasks) console.log(`${t.id}  ${(t.agentName || '-').padEnd(12)} ${t.branch}`);
      console.log(`Run them all: wf3 run-all`);
      break;
    }
    case 'list':
      printTasks(fleet.list());
      break;
    case 'run': {
      const task = await fleet.runTask(positional[1]);
      console.log(`${task.id} ${task.status} (exit ${task.run.code}, ${task.run.durationMs} ms)`);
      if (task.run.outputTail) console.log(task.run.outputTail);
      break;
    }
    case 'run-all': {
      const result = await fleet.runAll({ concurrency: Number(flags.concurrency) || 3 });
      for (const r of result.ran) console.log(`${r.id} ${r.status} (exit ${r.code})`);
      for (const b of result.blocked) console.log(`${b.id} blocked, waiting on ${b.waitingOn.join(', ')}`);
      if (!result.ran.length && !result.blocked.length) console.log('No queued tasks.');
      break;
    }
    case 'test': {
      const task = await fleet.testTask(positional[1], positional.slice(2).join(' ') || undefined);
      console.log(`${task.id} tests ${task.test.code === 0 ? 'passed' : 'failed'} (exit ${task.test.code}, ${task.test.durationMs} ms)`);
      if (task.test.outputTail) console.log(task.test.outputTail);
      break;
    }
    case 'compare':
      printCompare(fleet.compare(positional.slice(1)));
      break;
    case 'diff':
      process.stdout.write(fleet.diffTask(positional[1]));
      break;
    case 'note': {
      const task = fleet.addNote(positional[1], positional.slice(2).join(' '));
      console.log(`Note added to ${task.id} (${task.notes.length} total).`);
      break;
    }
    case 'commit': {
      const result = fleet.commitTask(positional[1], positional.slice(2).join(' ') || undefined);
      console.log(result.committed ? `Committed ${result.head.slice(0, 8)} on ${result.task.branch}` : `Already committed at ${result.head.slice(0, 8)}`);
      break;
    }
    case 'patch': {
      const patch = fleet.patchTask(positional[1]);
      if (flags.out) {
        fs.writeFileSync(flags.out, patch);
        console.log(`Patch written to ${flags.out} (${patch.length} bytes)`);
      } else {
        process.stdout.write(patch);
      }
      break;
    }
    case 'merge': {
      const result = fleet.mergeTask(positional[1]);
      console.log(`Merged ${result.task.branch} into the main checkout (${result.head.slice(0, 8)}).`);
      console.log(`Clean up its worktree with: wf3 prune`);
      break;
    }
    case 'discard': {
      const task = fleet.discardTask(positional[1]);
      console.log(`${task.id} discarded; worktree and branch removed.`);
      break;
    }
    case 'prune': {
      const removed = fleet.prune();
      console.log(removed.length ? `Removed worktrees for: ${removed.join(', ')}` : 'Nothing to prune.');
      break;
    }
    case 'serve': {
      const port = Number(flags.port) || 4173;
      const server = createServer(fleet, { token: process.env.WF3_TOKEN || '' });
      server.listen(port, '127.0.0.1', () => {
        console.log(`WF-3 studio for ${fleet.repo}`);
        console.log(`Open http://127.0.0.1:${port}/  (local only${process.env.WF3_TOKEN ? ', writes need the WF3_TOKEN header' : ''})`);
      });
      break;
    }
    default:
      console.error(`Unknown command: ${command}\n`);
      console.log(HELP);
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`wf3: ${err.message || err}`);
  process.exitCode = 1;
});
