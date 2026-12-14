'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(data) });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1024 * 1024) reject(new Error('body too large'));
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function createServer(fleet, { token = '' } = {}) {
  const indexFile = path.join(__dirname, '..', 'public', 'index.html');
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (req.method === 'GET' && url.pathname === '/') {
        const html = fs.readFileSync(indexFile, 'utf8');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(html);
      }
      if (req.method === 'GET' && url.pathname === '/api/fleet') {
        return sendJson(res, 200, { repo: fleet.repo, tasks: fleet.list(), compare: fleet.compare(), blocked: fleet.blockedTasks() });
      }
      const diffMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/diff$/);
      if (req.method === 'GET' && diffMatch) {
        return sendJson(res, 200, { diff: fleet.diffTask(decodeURIComponent(diffMatch[1])) });
      }
      if (req.method !== 'POST') return sendJson(res, 404, { error: 'not found' });
      if (token && req.headers['x-wf3-token'] !== token) {
        return sendJson(res, 401, { error: 'missing or wrong x-wf3-token header' });
      }
      const body = await readBody(req);
      if (url.pathname === '/api/tasks') {
        return sendJson(res, 201, { task: fleet.addTask(body) });
      }
      if (url.pathname === '/api/race') {
        return sendJson(res, 201, { tasks: fleet.race(body) });
      }
      if (url.pathname === '/api/run-all') {
        return sendJson(res, 200, await fleet.runAll(body));
      }
      if (url.pathname === '/api/prune') {
        return sendJson(res, 200, { removed: fleet.prune() });
      }
      const actionMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/(run|test|note|commit|merge|discard)$/);
      if (actionMatch) {
        const id = decodeURIComponent(actionMatch[1]);
        const action = actionMatch[2];
        if (action === 'run') return sendJson(res, 200, { task: await fleet.runTask(id, body) });
        if (action === 'test') return sendJson(res, 200, { task: await fleet.testTask(id, body.command, body) });
        if (action === 'note') return sendJson(res, 200, { task: fleet.addNote(id, body.text) });
        if (action === 'commit') return sendJson(res, 200, fleet.commitTask(id, body.message));
        if (action === 'merge') return sendJson(res, 200, fleet.mergeTask(id));
        if (action === 'discard') return sendJson(res, 200, { task: fleet.discardTask(id) });
      }
      return sendJson(res, 404, { error: 'not found' });
    } catch (err) {
      return sendJson(res, 400, { error: String(err.message || err) });
    }
  });
}

module.exports = { createServer };
