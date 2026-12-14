#!/usr/bin/env node
'use strict';

// Minimal MCP stdio server (newline-delimited JSON-RPC 2.0), zero dependencies.
// Point it at a repository with WF3_REPO or the first CLI argument.

const readline = require('node:readline');
const { Fleet } = require('./fleet');

const fleet = new Fleet(process.env.WF3_REPO || process.argv[2] || process.cwd());

const TOOLS = [
  {
    name: 'fleet_list',
    description: 'List every fleet task with status, branch, worktree and change counts.',
    inputSchema: { type: 'object', properties: {} },
    run: () => fleet.list(),
  },
  {
    name: 'fleet_add',
    description: 'Create a task in its own git worktree and branch. Agent is any shell command; it receives WF3_PROMPT and WF3_PROMPT_FILE.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        prompt: { type: 'string' },
        agent: { type: 'string' },
        agentName: { type: 'string' },
        base: { type: 'string' },
        dependsOn: { type: 'array', items: { type: 'string' } },
        testCommand: { type: 'string' },
      },
      required: ['title'],
    },
    run: (args) => fleet.addTask(args),
  },
  {
    name: 'fleet_race',
    description: 'Race several agent commands on the same prompt, each in its own worktree.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        prompt: { type: 'string' },
        agents: {
          type: 'array',
          items: {
            type: 'object',
            properties: { name: { type: 'string' }, command: { type: 'string' } },
            required: ['command'],
          },
        },
        testCommand: { type: 'string' },
      },
      required: ['title', 'agents'],
    },
    run: (args) => fleet.race(args),
  },
  {
    name: 'fleet_run',
    description: 'Run one task agent command inside its worktree, or run all ready tasks when id is omitted.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, concurrency: { type: 'number' } },
    },
    run: async (args) => (args.id ? fleet.runTask(args.id) : fleet.runAll({ concurrency: args.concurrency || 3 })),
  },
  {
    name: 'fleet_compare',
    description: 'Rank finished candidates by test result, churn and file count, with a score breakdown.',
    inputSchema: {
      type: 'object',
      properties: { ids: { type: 'array', items: { type: 'string' } } },
    },
    run: (args) => fleet.compare(args.ids),
  },
  {
    name: 'fleet_diff',
    description: 'Show the full diff (including untracked files) a task produced against its base commit.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
    run: (args) => fleet.diffTask(args.id),
  },
  {
    name: 'fleet_note',
    description: 'Attach a review note to a task.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, text: { type: 'string' } },
      required: ['id', 'text'],
    },
    run: (args) => fleet.addNote(args.id, args.text),
  },
];

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

async function handle(message) {
  const { id, method, params } = message;
  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: (params && params.protocolVersion) || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'wf-3', version: '1.0.0' },
      },
    });
  }
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/list') {
    return send({
      jsonrpc: '2.0',
      id,
      result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) },
    });
  }
  if (method === 'tools/call') {
    const tool = TOOLS.find((t) => t.name === (params && params.name));
    if (!tool) {
      return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool: ${params && params.name}` } });
    }
    try {
      const value = await tool.run((params && params.arguments) || {});
      const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
      return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } });
    } catch (err) {
      return send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: String(err.message || err) }], isError: true },
      });
    }
  }
  if (id !== undefined) {
    return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method: ${method}` } });
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  handle(message).catch(() => {});
});
