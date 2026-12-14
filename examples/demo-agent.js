'use strict';

// A stand-in "agent" for trying WF-3 without a real coding agent.
// It appends a line naming its task to AGENT-NOTES.md in its worktree,
// so you can watch parallel worktrees stay isolated from each other.
//
//   wf3 race "Leave a note" \
//     --agent one='node /path/to/examples/demo-agent.js' \
//     --agent two='node /path/to/examples/demo-agent.js'
//   wf3 run-all && wf3 compare

const fs = require('node:fs');

const line = `- ${process.env.WF3_TASK_ID || 'task'} on ${process.env.WF3_BRANCH || 'unknown branch'}: ${process.env.WF3_PROMPT || ''}\n`;
fs.appendFileSync('AGENT-NOTES.md', line);
console.log(`demo agent wrote a note for ${process.env.WF3_TASK_ID || 'task'}`);
