'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

const STATUSES = ['queued', 'running', 'done', 'failed', 'merged', 'discarded'];
const DONE_LIKE = new Set(['done', 'merged']);

function slugify(text, fallback = 'task') {
  const slug = String(text || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40)
    .replace(/-$/g, '');
  return slug || fallback;
}

function tail(text, max = 4000) {
  const s = String(text || '');
  return s.length <= max ? s : '…' + s.slice(-max);
}

function parseNumstat(text) {
  const files = [];
  let insertions = 0;
  let deletions = 0;
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    const [add, del, ...rest] = line.split('\t');
    const file = rest.join('\t');
    const a = add === '-' ? 0 : Number(add) || 0;
    const d = del === '-' ? 0 : Number(del) || 0;
    insertions += a;
    deletions += d;
    files.push({ file, insertions: a, deletions: d, binary: add === '-' });
  }
  return { files, insertions, deletions };
}

function scoreCandidate(task, inspection) {
  const parts = [];
  let score = 50;
  parts.push({ label: 'base', points: 50 });
  if (task.test && task.test.code === 0) {
    score += 30;
    parts.push({ label: 'tests pass', points: 30 });
  } else if (task.test) {
    score -= 30;
    parts.push({ label: 'tests fail', points: -30 });
  } else {
    parts.push({ label: 'tests not run', points: 0 });
  }
  if (task.run && task.run.code !== 0) {
    score -= 15;
    parts.push({ label: 'agent exited non-zero', points: -15 });
  }
  const churn = (inspection.insertions || 0) + (inspection.deletions || 0);
  const churnPenalty = Math.min(20, Math.floor(churn / 25));
  if (churnPenalty) {
    score -= churnPenalty;
    parts.push({ label: `churn ${churn} lines`, points: -churnPenalty });
  }
  const filePenalty = Math.min(10, Math.max(0, (inspection.changedFiles || 0) - 3));
  if (filePenalty) {
    score -= filePenalty;
    parts.push({ label: `${inspection.changedFiles} files changed`, points: -filePenalty });
  }
  if (inspection.changedFiles === 0) {
    score -= 20;
    parts.push({ label: 'no changes produced', points: -20 });
  }
  return { score: Math.max(0, Math.min(100, score)), parts };
}

function runCommand(command, cwd, env = {}, timeoutMs = 30 * 60 * 1000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(command, {
      cwd,
      shell: true,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let timedOut = false;
    const cap = 512 * 1024;
    const onData = (chunk) => {
      if (output.length < cap) output += chunk.toString('utf8');
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 3000).unref();
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: 127, output: output + String(err.message), durationMs: Date.now() - started, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code === null ? 124 : code, output, durationMs: Date.now() - started, timedOut });
    });
  });
}

class Fleet {
  constructor(repoPath) {
    this.repo = path.resolve(repoPath || process.cwd());
    this.stateDir = path.join(this.repo, '.wf3');
    this.stateFile = path.join(this.stateDir, 'fleet.json');
    this.state = null;
  }

  git(args, cwd = this.repo) {
    return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trimEnd();
  }

  gitMaybe(args, cwd = this.repo) {
    try {
      return this.git(args, cwd);
    } catch {
      return null;
    }
  }

  assertRepo() {
    const top = this.gitMaybe(['rev-parse', '--show-toplevel']);
    if (!top) throw new Error(`not a git repository: ${this.repo}`);
    this.repo = path.resolve(top);
    this.stateDir = path.join(this.repo, '.wf3');
    this.stateFile = path.join(this.stateDir, 'fleet.json');
    if (!this.gitMaybe(['rev-parse', '--verify', 'HEAD'])) {
      throw new Error('repository has no commits yet — make an initial commit first');
    }
    return this.repo;
  }

  init() {
    this.assertRepo();
    fs.mkdirSync(path.join(this.stateDir, 'logs'), { recursive: true });
    fs.mkdirSync(path.join(this.stateDir, 'prompts'), { recursive: true });
    // Keep fleet state out of git status without touching the tracked .gitignore.
    const exclude = this.gitMaybe(['rev-parse', '--git-path', 'info/exclude']);
    if (exclude) {
      const excludePath = path.isAbsolute(exclude) ? exclude : path.join(this.repo, exclude);
      fs.mkdirSync(path.dirname(excludePath), { recursive: true });
      const current = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
      if (!current.split('\n').includes('.wf3/')) {
        fs.appendFileSync(excludePath, (current.endsWith('\n') || !current ? '' : '\n') + '.wf3/\n');
      }
    }
    if (fs.existsSync(this.stateFile)) {
      this.load();
    } else {
      this.state = {
        version: 1,
        repo: this.repo,
        createdAt: new Date().toISOString(),
        seq: 0,
        tasks: [],
      };
      this.save();
    }
    return this.state;
  }

  load() {
    if (!fs.existsSync(this.stateFile)) return this.init();
    this.state = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
    if (!Array.isArray(this.state.tasks)) this.state.tasks = [];
    return this.state;
  }

  ensure() {
    if (!this.state) this.load();
    return this.state;
  }

  save() {
    fs.mkdirSync(this.stateDir, { recursive: true });
    const tmp = this.stateFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n');
    fs.renameSync(tmp, this.stateFile);
  }

  worktreeRoot() {
    return path.join(path.dirname(this.repo), path.basename(this.repo) + '.wf3');
  }

  getTask(id) {
    this.ensure();
    const task = this.state.tasks.find((t) => t.id === id || t.branch === id);
    if (!task) throw new Error(`unknown task: ${id}`);
    return task;
  }

  checkDeps(dependsOn) {
    this.ensure();
    for (const dep of dependsOn || []) {
      if (!this.state.tasks.some((t) => t.id === dep)) {
        throw new Error(`unknown dependency task: ${dep}`);
      }
    }
  }

  addTask({ title, prompt = '', agent = '', agentName = '', base = 'HEAD', dependsOn = [], group = null, testCommand = '' } = {}) {
    this.ensure();
    if (!title || !String(title).trim()) throw new Error('title is required');
    this.checkDeps(dependsOn);
    const baseCommit = this.gitMaybe(['rev-parse', '--verify', `${base}^{commit}`]);
    if (!baseCommit) throw new Error(`cannot resolve base ref: ${base}`);
    this.state.seq += 1;
    const id = 't' + this.state.seq;
    const slug = slugify(agentName ? `${title}-${agentName}` : title);
    const branch = `wf3/${slug}-${id}`;
    const worktree = path.join(this.worktreeRoot(), `${slug}-${id}`);
    if (fs.existsSync(worktree)) throw new Error(`worktree path already exists: ${worktree}`);
    fs.mkdirSync(this.worktreeRoot(), { recursive: true });
    this.git(['worktree', 'add', '-b', branch, worktree, baseCommit]);
    const task = {
      id,
      title: String(title).trim(),
      prompt: String(prompt || ''),
      agent: String(agent || ''),
      agentName: String(agentName || ''),
      branch,
      worktree,
      baseRef: base,
      baseCommit,
      dependsOn: [...dependsOn],
      group,
      testCommand: String(testCommand || ''),
      status: 'queued',
      notes: [],
      run: null,
      test: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const promptFile = path.join(this.stateDir, 'prompts', `${id}.md`);
    fs.mkdirSync(path.dirname(promptFile), { recursive: true });
    fs.writeFileSync(promptFile, `# ${task.title}\n\n${task.prompt}\n`);
    task.promptFile = promptFile;
    this.state.tasks.push(task);
    this.save();
    return task;
  }

  race({ title, prompt = '', agents = [], base = 'HEAD', testCommand = '' } = {}) {
    if (!Array.isArray(agents) || agents.length === 0) throw new Error('race needs at least one agent');
    this.ensure();
    const group = 'race-' + (this.state.seq + 1);
    const tasks = [];
    for (const entry of agents) {
      const agent = typeof entry === 'string' ? { name: '', command: entry } : entry;
      if (!agent.command) throw new Error('each race agent needs a command');
      tasks.push(this.addTask({
        title,
        prompt,
        agent: agent.command,
        agentName: agent.name || '',
        base,
        group,
        testCommand,
      }));
    }
    return tasks;
  }

  inspect(task) {
    const exists = fs.existsSync(task.worktree);
    if (!exists) {
      return { exists: false, dirty: false, changedFiles: 0, insertions: 0, deletions: 0, untracked: [], commitsAhead: 0, files: [] };
    }
    const status = this.gitMaybe(['status', '--porcelain'], task.worktree) || '';
    const untracked = status
      .split('\n')
      .filter((l) => l.startsWith('?? '))
      .map((l) => l.slice(3).trim());
    const numstat = parseNumstat(this.gitMaybe(['diff', '--numstat', task.baseCommit], task.worktree) || '');
    const commitsAhead = Number(this.gitMaybe(['rev-list', '--count', `${task.baseCommit}..HEAD`], task.worktree) || 0);
    const tracked = new Set(numstat.files.map((f) => f.file));
    const files = [...numstat.files];
    for (const file of untracked) {
      if (!tracked.has(file)) files.push({ file, insertions: 0, deletions: 0, untracked: true });
    }
    return {
      exists: true,
      dirty: status.trim().length > 0,
      changedFiles: files.length,
      insertions: numstat.insertions,
      deletions: numstat.deletions,
      untracked,
      commitsAhead,
      files,
    };
  }

  list() {
    this.ensure();
    return this.state.tasks.map((task) => ({ ...task, inspection: this.inspect(task) }));
  }

  readyTasks() {
    this.ensure();
    return this.state.tasks.filter((task) => {
      if (task.status !== 'queued') return false;
      return task.dependsOn.every((dep) => {
        const d = this.state.tasks.find((t) => t.id === dep);
        return d && DONE_LIKE.has(d.status);
      });
    });
  }

  blockedTasks() {
    this.ensure();
    const ready = new Set(this.readyTasks().map((t) => t.id));
    return this.state.tasks
      .filter((t) => t.status === 'queued' && !ready.has(t.id))
      .map((t) => ({
        id: t.id,
        waitingOn: t.dependsOn.filter((dep) => {
          const d = this.state.tasks.find((x) => x.id === dep);
          return !d || !DONE_LIKE.has(d.status);
        }),
      }));
  }

  async runTask(id, { timeoutMs } = {}) {
    const task = this.getTask(id);
    if (!task.agent) throw new Error(`task ${id} has no agent command`);
    if (!fs.existsSync(task.worktree)) throw new Error(`worktree is gone for task ${id}: ${task.worktree}`);
    task.status = 'running';
    task.updatedAt = new Date().toISOString();
    this.save();
    const result = await runCommand(task.agent, task.worktree, {
      WF3_TASK_ID: task.id,
      WF3_TITLE: task.title,
      WF3_PROMPT: task.prompt,
      WF3_PROMPT_FILE: task.promptFile || '',
      WF3_BRANCH: task.branch,
      WF3_WORKTREE: task.worktree,
      WF3_REPO: this.repo,
    }, timeoutMs);
    const logFile = path.join(this.stateDir, 'logs', `${task.id}.log`);
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, result.output);
    task.run = {
      code: result.code,
      durationMs: result.durationMs,
      timedOut: result.timedOut,
      logFile,
      outputTail: tail(result.output, 2000),
      at: new Date().toISOString(),
    };
    task.status = result.code === 0 ? 'done' : 'failed';
    task.updatedAt = new Date().toISOString();
    this.save();
    return task;
  }

  async runAll({ concurrency = 3, timeoutMs } = {}) {
    const limit = Math.max(1, Number(concurrency) || 1);
    const results = [];
    for (;;) {
      const ready = this.readyTasks();
      if (ready.length === 0) break;
      for (let i = 0; i < ready.length; i += limit) {
        const batch = ready.slice(i, i + limit);
        const settled = await Promise.all(batch.map((t) => this.runTask(t.id, { timeoutMs })));
        results.push(...settled.map((t) => ({ id: t.id, status: t.status, code: t.run ? t.run.code : null })));
      }
    }
    return { ran: results, blocked: this.blockedTasks() };
  }

  async testTask(id, command, { timeoutMs } = {}) {
    const task = this.getTask(id);
    const cmd = command || task.testCommand;
    if (!cmd) throw new Error(`no test command for task ${id} (pass one or set --test when adding)`);
    if (!fs.existsSync(task.worktree)) throw new Error(`worktree is gone for task ${id}`);
    const result = await runCommand(cmd, task.worktree, {
      WF3_TASK_ID: task.id,
      WF3_BRANCH: task.branch,
    }, timeoutMs);
    const logFile = path.join(this.stateDir, 'logs', `${task.id}.test.log`);
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, result.output);
    task.test = {
      command: cmd,
      code: result.code,
      durationMs: result.durationMs,
      timedOut: result.timedOut,
      logFile,
      outputTail: tail(result.output, 2000),
      at: new Date().toISOString(),
    };
    task.updatedAt = new Date().toISOString();
    this.save();
    return task;
  }

  compare(ids) {
    this.ensure();
    const tasks = ids && ids.length
      ? ids.map((id) => this.getTask(id))
      : this.state.tasks.filter((t) => ['done', 'failed', 'merged'].includes(t.status));
    return tasks
      .map((task) => {
        const inspection = this.inspect(task);
        const { score, parts } = scoreCandidate(task, inspection);
        return {
          id: task.id,
          title: task.title,
          agentName: task.agentName,
          branch: task.branch,
          status: task.status,
          group: task.group,
          score,
          scoreParts: parts,
          changedFiles: inspection.changedFiles,
          insertions: inspection.insertions,
          deletions: inspection.deletions,
          commitsAhead: inspection.commitsAhead,
          testCode: task.test ? task.test.code : null,
          runCode: task.run ? task.run.code : null,
          durationMs: task.run ? task.run.durationMs : null,
        };
      })
      .sort((a, b) => b.score - a.score || a.changedFiles - b.changedFiles);
  }

  diffTask(id, { maxBytes = 200 * 1024 } = {}) {
    const task = this.getTask(id);
    if (!fs.existsSync(task.worktree)) throw new Error(`worktree is gone for task ${id}`);
    let diff = this.gitMaybe(['diff', '--binary', task.baseCommit], task.worktree) || '';
    const inspection = this.inspect(task);
    for (const file of inspection.untracked) {
      const full = path.join(task.worktree, file);
      try {
        const stat = fs.statSync(full);
        if (!stat.isFile()) continue;
        const buf = fs.readFileSync(full);
        if (buf.includes(0)) {
          diff += `\n--- untracked binary file: ${file} (${stat.size} bytes)\n`;
        } else {
          diff += `\n--- untracked file: ${file}\n` + buf.toString('utf8').slice(0, 20000);
          if (!diff.endsWith('\n')) diff += '\n';
        }
      } catch {
        // File vanished between status and read; skip it.
      }
    }
    if (diff.length > maxBytes) diff = diff.slice(0, maxBytes) + '\n… diff truncated …\n';
    return diff || '(no changes)\n';
  }

  addNote(id, text) {
    const task = this.getTask(id);
    if (!text || !String(text).trim()) throw new Error('note text is required');
    task.notes.push({ text: String(text).trim(), at: new Date().toISOString() });
    task.updatedAt = new Date().toISOString();
    this.save();
    return task;
  }

  commitTask(id, message) {
    const task = this.getTask(id);
    if (!fs.existsSync(task.worktree)) throw new Error(`worktree is gone for task ${id}`);
    this.git(['add', '-A'], task.worktree);
    const staged = this.gitMaybe(['diff', '--cached', '--name-only'], task.worktree);
    if (!staged) {
      const ahead = Number(this.gitMaybe(['rev-list', '--count', `${task.baseCommit}..HEAD`], task.worktree) || 0);
      if (ahead === 0) throw new Error(`task ${id} has no changes to commit`);
      return { task, committed: false, head: this.git(['rev-parse', 'HEAD'], task.worktree) };
    }
    this.git(['commit', '-m', message || `${task.title} (${task.id})`], task.worktree);
    task.updatedAt = new Date().toISOString();
    this.save();
    return { task, committed: true, head: this.git(['rev-parse', 'HEAD'], task.worktree) };
  }

  patchTask(id) {
    const task = this.getTask(id);
    if (!fs.existsSync(task.worktree)) throw new Error(`worktree is gone for task ${id}`);
    const inspection = this.inspect(task);
    if (inspection.dirty) throw new Error(`task ${id} has uncommitted changes — commit it first, then export the patch`);
    if (inspection.commitsAhead === 0) throw new Error(`task ${id} has no commits ahead of its base`);
    return this.git(['diff', '--binary', `${task.baseCommit}..HEAD`], task.worktree) + '\n';
  }

  mainIsClean() {
    const status = this.gitMaybe(['status', '--porcelain']) || '';
    return status
      .split('\n')
      .filter((l) => l.trim() && !l.slice(3).startsWith('.wf3/'))
      .length === 0;
  }

  mergeTask(id) {
    const task = this.getTask(id);
    if (!fs.existsSync(task.worktree)) throw new Error(`worktree is gone for task ${id}`);
    const inspection = this.inspect(task);
    if (inspection.dirty) throw new Error(`task ${id} has uncommitted changes — commit it before merging`);
    if (inspection.commitsAhead === 0) throw new Error(`task ${id} has no commits to merge`);
    if (!this.mainIsClean()) throw new Error('main checkout has uncommitted changes — commit or stash them before merging a winner');
    const before = this.git(['rev-parse', 'HEAD']);
    try {
      this.git(['merge', '--no-ff', task.branch, '-m', `Merge ${task.branch}: ${task.title}`]);
    } catch (err) {
      this.gitMaybe(['merge', '--abort']);
      throw new Error(`merge of ${task.branch} conflicted and was aborted; resolve it manually in ${task.worktree}. ${tail(err.stdout || err.message, 500)}`);
    }
    task.status = 'merged';
    task.mergedAt = new Date().toISOString();
    task.updatedAt = task.mergedAt;
    this.save();
    return { task, before, head: this.git(['rev-parse', 'HEAD']) };
  }

  discardTask(id) {
    const task = this.getTask(id);
    if (fs.existsSync(task.worktree)) {
      this.gitMaybe(['worktree', 'remove', '--force', task.worktree]);
      if (fs.existsSync(task.worktree)) fs.rmSync(task.worktree, { recursive: true, force: true });
    }
    this.gitMaybe(['worktree', 'prune']);
    if (this.gitMaybe(['rev-parse', '--verify', `refs/heads/${task.branch}`])) {
      this.gitMaybe(['branch', '-D', task.branch]);
    }
    if (task.status !== 'merged') task.status = 'discarded';
    task.worktreeRemoved = true;
    task.updatedAt = new Date().toISOString();
    this.save();
    return task;
  }

  prune() {
    this.ensure();
    const removed = [];
    for (const task of this.state.tasks) {
      if (['merged', 'discarded'].includes(task.status) && fs.existsSync(task.worktree)) {
        this.discardTask(task.id);
        removed.push(task.id);
      }
    }
    this.gitMaybe(['worktree', 'prune']);
    return removed;
  }
}

module.exports = { Fleet, slugify, parseNumstat, scoreCandidate, runCommand, STATUSES };
