'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { Fleet, slugify, parseNumstat, scoreCandidate } = require('../src/fleet');
const { createServer } = require('../src/server');

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wf3-test-'));
  const repo = path.join(root, 'app');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'math.js'), 'module.exports = { add: (a, b) => a - b };\n');
  fs.writeFileSync(
    path.join(repo, 'test.js'),
    "const { add } = require('./math');\nif (add(2, 3) !== 5) process.exit(1);\nconsole.log('ok');\n",
  );
  const git = (args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git(['init', '-q']);
  git(['config', 'user.email', 'test@wf3.local']);
  git(['config', 'user.name', 'WF-3 Test']);
  git(['add', '-A']);
  git(['commit', '-qm', 'initial']);
  const fleet = new Fleet(repo);
  fleet.init();
  return { root, repo, fleet };
}

function agentWriting(root, name, code) {
  const script = path.join(root, `${name}.js`);
  fs.writeFileSync(script, `require('node:fs').writeFileSync('math.js', ${JSON.stringify(code)});\n`);
  return `node ${JSON.stringify(script)}`;
}

const GOOD = 'module.exports = { add: (a, b) => a + b };\n';
const BAD = 'module.exports = { add: (a, b) => a * b };\n';

test('slugify makes branch-safe slugs', () => {
  assert.equal(slugify('Fix the Login Bug!'), 'fix-the-login-bug');
  assert.equal(slugify('  '), 'task');
  assert.equal(slugify('a'.repeat(80)).length, 40);
});

test('parseNumstat totals insertions and deletions', () => {
  const parsed = parseNumstat('3\t1\tmath.js\n-\t-\tlogo.png\n10\t0\tnew.js\n');
  assert.equal(parsed.insertions, 13);
  assert.equal(parsed.deletions, 1);
  assert.equal(parsed.files.length, 3);
  assert.equal(parsed.files[1].binary, true);
});

test('scoreCandidate rewards passing tests and penalises churn', () => {
  const passing = scoreCandidate(
    { test: { code: 0 }, run: { code: 0 } },
    { changedFiles: 1, insertions: 2, deletions: 1 },
  );
  assert.equal(passing.score, 80);
  const failing = scoreCandidate(
    { test: { code: 1 }, run: { code: 0 } },
    { changedFiles: 9, insertions: 900, deletions: 100 },
  );
  assert.ok(failing.score < 20);
  const empty = scoreCandidate({ test: null, run: { code: 0 } }, { changedFiles: 0, insertions: 0, deletions: 0 });
  assert.equal(empty.score, 30);
});

test('init creates state and keeps .wf3 out of git status', () => {
  const { repo, fleet } = makeRepo();
  assert.ok(fs.existsSync(path.join(repo, '.wf3', 'fleet.json')));
  const status = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' });
  assert.equal(status.trim(), '');
  assert.equal(fleet.mainIsClean(), true);
});

test('addTask creates an isolated worktree and branch', () => {
  const { repo, fleet } = makeRepo();
  const task = fleet.addTask({ title: 'Fix add', prompt: 'fix it', agent: 'true', agentName: 'fake' });
  assert.equal(task.id, 't1');
  assert.match(task.branch, /^wf3\/fix-add-fake-t1$/);
  assert.ok(fs.existsSync(path.join(task.worktree, 'math.js')));
  assert.ok(fs.readFileSync(task.promptFile, 'utf8').includes('fix it'));
  // Editing the worktree does not touch the main checkout.
  fs.writeFileSync(path.join(task.worktree, 'math.js'), GOOD);
  assert.match(fs.readFileSync(path.join(repo, 'math.js'), 'utf8'), /a - b/);
  const inspection = fleet.inspect(task);
  assert.equal(inspection.changedFiles, 1);
  assert.equal(inspection.dirty, true);
});

test('addTask rejects unknown dependencies and bad base refs', () => {
  const { fleet } = makeRepo();
  assert.throws(() => fleet.addTask({ title: 'x', dependsOn: ['nope'] }), /unknown dependency/);
  assert.throws(() => fleet.addTask({ title: 'x', base: 'no-such-ref' }), /cannot resolve base/);
  assert.throws(() => fleet.addTask({ title: ' ' }), /title is required/);
});

test('race creates one worktree per agent under one group', () => {
  const { root, fleet } = makeRepo();
  const tasks = fleet.race({
    title: 'Fix add',
    prompt: 'fix',
    agents: [
      { name: 'a', command: agentWriting(root, 'a', GOOD) },
      { name: 'b', command: agentWriting(root, 'b', BAD) },
    ],
    testCommand: 'node test.js',
  });
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].group, tasks[1].group);
  assert.notEqual(tasks[0].worktree, tasks[1].worktree);
  assert.notEqual(tasks[0].branch, tasks[1].branch);
});

test('runTask runs the agent in its worktree with prompt env', async () => {
  const { fleet } = makeRepo();
  const task = fleet.addTask({
    title: 'Write prompt out',
    prompt: 'hello prompt',
    agent: 'node -e "require(\'fs\').writeFileSync(\'seen.txt\', process.env.WF3_PROMPT + \'|\' + process.env.WF3_TASK_ID)"',
  });
  const ran = await fleet.runTask(task.id);
  assert.equal(ran.status, 'done');
  assert.equal(ran.run.code, 0);
  assert.equal(fs.readFileSync(path.join(task.worktree, 'seen.txt'), 'utf8'), 'hello prompt|t1');
  assert.ok(fs.existsSync(ran.run.logFile));
});

test('runTask marks a failing agent as failed', async () => {
  const { fleet } = makeRepo();
  const task = fleet.addTask({ title: 'Boom', agent: 'node -e "process.exit(3)"' });
  const ran = await fleet.runTask(task.id);
  assert.equal(ran.status, 'failed');
  assert.equal(ran.run.code, 3);
});

test('runAll runs ready tasks in parallel and respects dependencies', async () => {
  const { root, fleet } = makeRepo();
  const first = fleet.addTask({ title: 'First', agent: agentWriting(root, 'first', GOOD) });
  const second = fleet.addTask({ title: 'Second', agent: 'true', dependsOn: [first.id] });
  const orphan = fleet.addTask({ title: 'Orphan', agent: 'true', dependsOn: [second.id] });
  assert.deepEqual(fleet.readyTasks().map((t) => t.id), [first.id]);
  assert.equal(fleet.blockedTasks().length, 2);
  const result = await fleet.runAll({ concurrency: 2 });
  assert.deepEqual(result.ran.map((r) => r.id), [first.id, second.id, orphan.id]);
  assert.equal(result.blocked.length, 0);
  assert.ok(result.ran.every((r) => r.status === 'done'));
});

test('testTask records pass and fail, compare ranks the winner first', async () => {
  const { root, fleet } = makeRepo();
  const tasks = fleet.race({
    title: 'Fix add',
    agents: [
      { name: 'bad', command: agentWriting(root, 'bad', BAD) },
      { name: 'good', command: agentWriting(root, 'good', GOOD) },
    ],
    testCommand: 'node test.js',
  });
  await fleet.runAll();
  for (const t of tasks) await fleet.testTask(t.id);
  const rows = fleet.compare();
  assert.equal(rows[0].agentName, 'good');
  assert.equal(rows[0].testCode, 0);
  assert.equal(rows[1].testCode, 1);
  assert.ok(rows[0].score > rows[1].score);
  assert.ok(rows[0].scoreParts.some((p) => p.label === 'tests pass'));
});

test('diffTask includes tracked changes and untracked files', async () => {
  const { fleet } = makeRepo();
  const task = fleet.addTask({
    title: 'Change things',
    agent: 'node -e "const fs=require(\'fs\');fs.writeFileSync(\'math.js\',\'module.exports={add:(a,b)=>a+b};\\n\');fs.writeFileSync(\'notes.txt\',\'brand new\\n\')"',
  });
  await fleet.runTask(task.id);
  const diff = fleet.diffTask(task.id);
  assert.match(diff, /a\+b/);
  assert.match(diff, /untracked file: notes\.txt/);
  assert.match(diff, /brand new/);
});

test('notes attach to a task and persist', () => {
  const { repo, fleet } = makeRepo();
  const task = fleet.addTask({ title: 'Review me', agent: 'true' });
  fleet.addNote(task.id, 'looks clean');
  const reloaded = new Fleet(repo);
  reloaded.load();
  assert.equal(reloaded.getTask(task.id).notes[0].text, 'looks clean');
  assert.throws(() => fleet.addNote(task.id, ' '), /note text/);
});

test('commit, patch and merge land the winner in the main checkout', async () => {
  const { repo, root, fleet } = makeRepo();
  const task = fleet.addTask({ title: 'Fix add', agent: agentWriting(root, 'winner', GOOD) });
  await fleet.runTask(task.id);
  assert.throws(() => fleet.patchTask(task.id), /uncommitted/);
  assert.throws(() => fleet.mergeTask(task.id), /uncommitted/);
  const committed = fleet.commitTask(task.id);
  assert.equal(committed.committed, true);
  const patch = fleet.patchTask(task.id);
  assert.match(patch, /a \+ b/);
  const merged = fleet.mergeTask(task.id);
  assert.equal(merged.task.status, 'merged');
  assert.match(fs.readFileSync(path.join(repo, 'math.js'), 'utf8'), /a \+ b/);
  const removed = fleet.prune();
  assert.deepEqual(removed, [task.id]);
  assert.equal(fs.existsSync(task.worktree), false);
});

test('merge refuses a dirty main checkout', async () => {
  const { repo, root, fleet } = makeRepo();
  const task = fleet.addTask({ title: 'Fix add', agent: agentWriting(root, 'w', GOOD) });
  await fleet.runTask(task.id);
  fleet.commitTask(task.id);
  fs.writeFileSync(path.join(repo, 'math.js'), '// local edit\n');
  assert.throws(() => fleet.mergeTask(task.id), /uncommitted changes/);
});

test('discard removes the worktree and branch', () => {
  const { repo, fleet } = makeRepo();
  const task = fleet.addTask({ title: 'Throwaway', agent: 'true' });
  const discarded = fleet.discardTask(task.id);
  assert.equal(discarded.status, 'discarded');
  assert.equal(fs.existsSync(task.worktree), false);
  const branches = execFileSync('git', ['branch', '--list', task.branch], { cwd: repo, encoding: 'utf8' });
  assert.equal(branches.trim(), '');
});

test('state survives a reload with task history intact', async () => {
  const { repo, root, fleet } = makeRepo();
  const task = fleet.addTask({ title: 'Fix add', agent: agentWriting(root, 'x', GOOD), testCommand: 'node test.js' });
  await fleet.runTask(task.id);
  await fleet.testTask(task.id);
  const reloaded = new Fleet(repo);
  const loaded = reloaded.getTask(task.id);
  assert.equal(loaded.status, 'done');
  assert.equal(loaded.test.code, 0);
  assert.equal(reloaded.list()[0].inspection.changedFiles, 1);
});

test('web studio serves the page and the fleet API', async () => {
  const { root, fleet } = makeRepo();
  const task = fleet.addTask({ title: 'Fix add', agent: agentWriting(root, 'web', GOOD), testCommand: 'node test.js' });
  const server = createServer(fleet, { token: 'secret' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await (await fetch(base + '/')).text();
    assert.match(page, /WF-3/);
    const data = await (await fetch(base + '/api/fleet')).json();
    assert.equal(data.tasks.length, 1);
    assert.equal(data.tasks[0].id, task.id);
    const denied = await fetch(`${base}/api/tasks/${task.id}/run`, { method: 'POST', body: '{}' });
    assert.equal(denied.status, 401);
    const ran = await fetch(`${base}/api/tasks/${task.id}/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wf3-token': 'secret' },
      body: '{}',
    });
    assert.equal(ran.status, 200);
    const diff = await (await fetch(`${base}/api/tasks/${task.id}/diff`)).json();
    assert.match(diff.diff, /a \+ b/);
  } finally {
    server.close();
  }
});

test('MCP server lists tools and answers a compare call', async () => {
  const { repo, fleet } = makeRepo();
  fleet.addTask({ title: 'Fix add', agent: 'true' });
  const child = spawn('node', [path.join(__dirname, '..', 'src', 'mcp.js'), repo], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = [];
  child.stdout.on('data', (chunk) => lines.push(...chunk.toString().split('\n').filter(Boolean)));
  const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'fleet_list', arguments: {} } });
  await new Promise((resolve) => setTimeout(resolve, 700));
  child.kill();
  const messages = lines.map((l) => JSON.parse(l));
  assert.equal(messages.find((m) => m.id === 1).result.serverInfo.name, 'wf-3');
  const tools = messages.find((m) => m.id === 2).result.tools.map((t) => t.name);
  assert.ok(tools.includes('fleet_race'));
  assert.ok(tools.includes('fleet_compare'));
  assert.match(messages.find((m) => m.id === 3).result.content[0].text, /Fix add/);
});

test('CLI demo races three agents and picks a passing winner', () => {
  const out = execFileSync('node', [path.join(__dirname, '..', 'src', 'cli.js'), 'demo'], {
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.match(out, /Racing 3 agents/);
  assert.match(out, /Winner so far: t\d/);
  assert.match(out, /tests ✓/);
});
