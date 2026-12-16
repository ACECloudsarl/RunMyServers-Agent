'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { allowed, deliver } = require('../desktop.js');

test('desktop accepts monitoring and chat operations only', () => {
    assert.ok(allowed('GET', '/report'));
    assert.ok(allowed('GET', '/chat/attach?sessionId=123'));
    assert.ok(allowed('POST', '/chat/stop'));
    assert.ok(!allowed('POST', '/exec'));
    assert.ok(!allowed('POST', '/update'));
    assert.ok(!allowed('GET', '/sessions/../exec'));
    assert.ok(!allowed('GET', 'https://example.com/report'));
});

test('retry a lost output acknowledgment without repeating the chat', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'rms-chat-'));
    const socket = join(dir, 'agent.sock');
    let runs = 0;
    const server = createServer((req, res) => {
        runs++;
        assert.equal(req.url, '/v1/chat');
        assert.equal(req.headers['x-aisystem-secret'], 'local');
        req.resume();
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.end('{"text":"hello"}\n');
    });
    server.listen(socket);
    await once(server, 'listening');
    t.after(() => {
        server.close();
        rmSync(dir, { recursive: true, force: true });
    });
    const packets = [];
    await deliver({ key: 'run', method: 'POST', path: '/chat', body: '{}' }, socket, 'local', async (route, body) => {
        packets.push(JSON.parse(body));
        if (packets.length === 1) throw new Error('dropped acknowledgment');
        return { status: 204, ok: true };
    });
    assert.equal(runs, 1);
    assert.deepEqual(packets[0], packets[1]);
    assert.equal(packets.at(-1).end, true);
    assert.equal(Buffer.from(packets[0].data, 'base64').toString(), '{"text":"hello"}\n');
});
