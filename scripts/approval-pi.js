// Pi extension for chats started with approval "manual" (see Approvals in server-api.js), loaded with
// `pi --extension`. Before each tool call it asks the agent over its root-only socket and waits for the
// operator's answer in RunMyServers; a refused or failed request blocks the call.

const net = require('node:net');

function ask(call, signal) {
    return new Promise(resolve => {
        const token = process.env.AISYSTEM_APPROVAL;
        const socketPath = process.env.AISYSTEM_APPROVAL_SOCKET || '/run/aisystem/approval.sock';
        if (!token) return resolve({ allow: false, reason: 'Approvals are on, but this chat has no approval link to RunMyServers, so nothing can run.' });
        if (signal?.aborted) return resolve({ allow: false, reason: "The tool call was cancelled." });
        const socket = net.connect(socketPath);
        const cancel = () => socket.destroy();
        signal?.addEventListener("abort", cancel, { once: true });
        let answer = '', settled = false;
        const done = reply => { if (!settled) { settled = true; resolve(reply); } };
        socket.setEncoding('utf8');
        socket.on('connect', () => socket.write(JSON.stringify({ token, ...call }) + '\n'));
        socket.on('data', chunk => { answer += chunk; });
        socket.on('error', error => done({ allow: false, reason: `Could not ask for approval (${error.code || error.message}), so this did not run.` }));
        socket.on('close', () => {
            signal?.removeEventListener('abort', cancel);
            let reply = null;
            try { reply = JSON.parse(answer.trim().split('\n')[0]); } catch {}
            done(reply?.allow === true ? { allow: true } : { allow: false, reason: reply?.reason || 'Not approved, so this did not run.' });
        });
    });
}

module.exports = function approvals(pi) {
    pi.on('tool_call', async event => {
        const reply = await ask({ tool: event.toolName, input: event.input, cwd: process.cwd() });
        if (!reply.allow) return { block: true, reason: reply.reason };
        return undefined;
    });
};

module.exports.ask = ask;
