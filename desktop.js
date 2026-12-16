'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

function endpoint(dashboard, route) {
    const base = new URL(dashboard);
    if (base.protocol !== 'https:' || base.username || base.password) throw new Error('Desktop requires HTTPS.');
    return new URL('/agent/' + route, base);
}

async function enroll(directory) {
    const { RMS_DASHBOARD: dashboard, RMS_CODE: code } = process.env;
    if (!code || !dashboard) throw new Error('Use a Desktop command from RunMyServers.');
    const url = endpoint(dashboard, 'enroll');
    const pending = path.join(directory, 'pending.json');
    let token = crypto.randomBytes(32).toString('hex');
    const codeHash = crypto.createHash('sha256').update(code).digest('hex');
    if (fs.existsSync(pending)) {
        const previous = JSON.parse(fs.readFileSync(pending, 'utf8'));
        if (previous.codeHash === codeHash && previous.dashboard === dashboard) token = previous.token;
    }
    fs.writeFileSync(pending, JSON.stringify({ dashboard, token, codeHash }), { mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
        let response;
        try {
            response = await fetch(url, {
                method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ code, desktopToken: token }),
            });
            const result = await response.json();
            if (!response.ok || !result.enrolled) throw new Error(result.error || 'Desktop enrollment failed.');
            break;
        } catch (error) {
            if (attempt === 2 || (response && response.status >= 400 && response.status < 500)) throw error;
            await delay(1000 * (attempt + 1));
        }
    }
    fs.renameSync(pending, path.join(directory, 'desktop.json'));
}

// Only the monitoring and chat API is available to the desktop connection.
function allowed(method, route) {
    const pathname = route.split('?')[0];
    if (method === 'GET') return /^\/(report|version|usage|models|projects|dirs|auth|processes|pm2\/logs|chat\/attach|sessions(\/[a-f0-9-]{36})?)$/i.test(pathname);
    if (method === 'POST') return pathname === '/chat' || pathname === '/chat/stop';
    return method === 'PUT' && /^\/chat\/attachments\/[a-f0-9-]{36}(\.[a-z0-9]{1,12})?$/i.test(pathname);
}

function localResponse(socketPath, secret, job) {
    const { method, path: route, piKeys } = job;
    if (!allowed(method, route)) throw new Error('Unsupported desktop operation.');
    const binary = method === 'PUT';
    const body = Buffer.from(job.body || '', binary ? 'base64' : 'utf8');
    const headers = {
        'x-aisystem-secret': secret,
        'content-type': binary ? 'application/octet-stream' : 'application/json',
        'content-length': body.length,
    };
    if (route === '/chat' && piKeys) headers['x-pi-api-keys'] = piKeys;
    return new Promise((resolve, reject) => {
        const request = http.request({ socketPath, path: '/v1' + route, headers, method }, resolve);
        request.on('error', reject);
        request.setTimeout(3600000, () => request.destroy(new Error('Desktop operation timed out.')));
        request.end(body);
    });
}

async function deliver(job, socket, secret, post) {
    let sequence = 0;
    async function send(status, live, bytes, end) {
        const packet = JSON.stringify({ key: job.key, sequence, status, live, data: bytes.toString('base64'), end });
        for (let attempt = 0; ; attempt++) {
            try {
                const response = await post('reply', packet);
                if (response.status < 500) {
                    if (!response.ok) return false;
                    sequence++;
                    return true;
                }
            } catch { /* Retry only the numbered output batch. */ }
            if (attempt === 3) return false;
            await delay(250 * 2 ** attempt);
        }
    }
    let response;
    try {
        response = await localResponse(socket, secret, job);
    } catch (error) {
        await send(502, false, Buffer.from(JSON.stringify({ error: error.message })), true);
        return;
    }
    const live = response.headers['content-type'] === 'application/x-ndjson';
    for await (const chunk of response) {
        for (let offset = 0; offset < chunk.length; offset += 128 * 1024) {
            if (!await send(response.statusCode, live, chunk.subarray(offset, offset + 128 * 1024), false)) return;
        }
    }
    await send(response.statusCode, live, Buffer.alloc(0), true);
}

async function connect({ dashboard, token }, socket, secret) {
    const post = (route, body) => fetch(endpoint(dashboard, 'desktop/' + route), {
        method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(35000),
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    });
    let backoff = 1000;
    for (;;) {
        try {
            const response = await post('poll');
            if (response.status === 401) {
                console.error('Desktop access revoked. Use a new Desktop command to reconnect.');
                return;
            }
            if (!response.ok) throw new Error('Dashboard returned HTTP ' + response.status);
            backoff = 1000;
            if (response.status === 204) continue;
            const job = await response.json();
            // Keep a poll available for monitoring and stop requests during long chats.
            void deliver(job, socket, secret, post).catch(() => console.error('Desktop stream interrupted.'));
        } catch {
            await delay(backoff + Math.random() * 500);
            backoff = Math.min(15000, backoff * 2);
        }
    }
}

if (require.main === module) {
    enroll(process.argv[2]).catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
module.exports = { connect, allowed, deliver };
