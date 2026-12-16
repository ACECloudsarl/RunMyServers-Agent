#!/usr/bin/env node
'use strict';

// PreToolUse hook for Claude Code and Codex in chats started with approval "manual" (see Approvals in
// server-api.js). The CLI runs it before every tool call with the call as JSON on stdin. It asks the
// agent over its root-only socket and waits for the operator's answer in RunMyServers:
//   allowed -> exit 0 without output, the tool runs
//   refused -> a "deny" decision with the reason, the tool does not run and the AI is told why
// When anything goes wrong (no token, no agent, bad input) the tool call is refused.

const net = require('node:net');

function deny(reason) {
    process.stdout.write(JSON.stringify({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
    }) + '\n');
    process.exit(0);
}

function ask(call) {
    const token = process.env.AISYSTEM_APPROVAL;
    const socketPath = process.env.AISYSTEM_APPROVAL_SOCKET || '/run/aisystem/approval.sock';
    if (!token) return deny('Approvals are on, but this chat has no approval link to RunMyServers, so nothing can run.');
    const socket = net.connect(socketPath);
    let answer = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(JSON.stringify({ token, ...call }) + '\n'));
    socket.on('data', chunk => { answer += chunk; });
    socket.on('error', error => deny(`Could not ask for approval (${error.code || error.message}), so this did not run.`));
    socket.on('close', () => {
        let reply = null;
        try { reply = JSON.parse(answer.trim().split('\n')[0]); } catch {}
        if (reply?.allow === true) process.exit(0);
        deny(typeof reply?.reason === 'string' && reply.reason ? reply.reason : 'Not approved, so this did not run.');
    });
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
    let event;
    try { event = JSON.parse(input); } catch { return deny('The tool call could not be read, so it did not run.'); }
    ask({ tool: event.tool_name, input: event.tool_input, cwd: event.cwd });
});
