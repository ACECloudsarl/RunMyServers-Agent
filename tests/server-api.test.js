'use strict';

// Run with: NODE_PATH=node_modules node --test tests/*.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const api = require('../server-api.js');

test('cache zones are read from nginx config', () => {
    const zones = api.parseCacheZones(`
        proxy_cache_path /data/nginx levels=1:2 keys_zone=mp4_cache:1024m max_size=688g inactive=3d use_temp_path=off;
        proxy_cache_path /data/media-cache levels=1:2 keys_zone=media_cache:16m max_size=20g inactive=30m;`);
    assert.deepEqual(zones.map(z => [z.zone, z.path, z.maxBytes, z.inactiveSeconds]), [
        ['mp4_cache', '/data/nginx', 688 * 1024 ** 3, 259200],
        ['media_cache', '/data/media-cache', 20 * 1024 ** 3, 1800],
    ]);
});

test('procfs parsers', () => {
    assert.deepEqual(api.parseProcStat('cpu  100 0 50 800 50 0 0 0 0 0\ncpu0 1'), { total: 1000, idle: 850, iowait: 50 });
    const net = api.parseNetDev('h1\nh2\n    lo: 5 0 0 0 0 0 0 0 5 0\n  eth0: 1000 2 0 0 0 0 0 0 4000 3 0\n');
    assert.deepEqual(net, { eth0: { rxBytes: 1000, txBytes: 4000 } });
    const disks = api.parseDiskStats(' 259 0 nvme0n1 10 0 2048 0 20 0 4096 0 0 300 0\n 7 0 loop0 1 0 1 0 1 0 1 0 0 1 0');
    assert.deepEqual(disks, { nvme0n1: { readBytes: 2048 * 512, writeBytes: 4096 * 512, busyMs: 300 } });
});

test('chat commands', () => {
    const claude = api.chatCommand({ provider: 'claude', message: 'hi', sessionId: '6961ef65-e575-437a-b21f-9126d0e625a0' });
    assert.deepEqual(claude.args.slice(0, 6), ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits']);
    assert.ok(!claude.args.includes('hi'), 'the message goes to stdin');
    assert.deepEqual(claude.args.slice(-2), ['--resume', '6961ef65-e575-437a-b21f-9126d0e625a0']);
    const codex = api.chatCommand({ provider: 'codex', message: 'hi', sessionId: '01a24c41-424f-7a80-9fdd-5d94af5232cd' });
    assert.deepEqual(codex.args.slice(0, 9), ['exec', 'resume', '--json', '--dangerously-bypass-approvals-and-sandbox',
        '--skip-git-repo-check', '--dangerously-bypass-hook-trust', '-c', codex.args[7], codex.args[8]]);
    assert.deepEqual(codex.args.slice(-2), ['01a24c41-424f-7a80-9fdd-5d94af5232cd', '-']);
});

test('manual approval adds the approval hook to every CLI', () => {
    const claude = api.chatCommand({ provider: 'claude', approval: 'manual' }).args;
    const settings = JSON.parse(claude[claude.indexOf('--settings') + 1]);
    assert.match(settings.hooks.PreToolUse[0].hooks[0].command, /scripts\/approval-hook\.js"$/);
    assert.equal(settings.hooks.PreToolUse[0].matcher, '*');
    const codex = api.chatCommand({ provider: 'codex', approval: 'manual' }).args;
    assert.ok(codex.includes('--dangerously-bypass-hook-trust'));
    assert.match(codex[codex.indexOf('-c') + 1], /^hooks\.PreToolUse=\[\{matcher="\*",hooks=\[\{type="command",command='.*approval-hook\.js"'/);
    const pi = api.chatCommand({ provider: 'pi', approval: 'manual' }).args;
    assert.match(pi[pi.indexOf('--extension') + 1], /scripts\/approval-pi\.js$/);
    // the hook is always there: the mode is decided per tool call, so a running chat can switch
    for (const provider of ['claude', 'codex', 'pi']) {
        assert.match(api.chatCommand({ provider }).args.join(' '), /approval-/);
    }
    assert.match(api.validateChat({ message: 'hi', approval: 'sometimes' }), /approval/);
    assert.equal(api.validateChat({ message: 'hi', approval: 'manual' }), null);
});

test('tool calls are described exactly for approval', () => {
    assert.equal(api.describeToolCall('Read', { file_path: '/etc/hosts' }), null);
    assert.equal(api.describeToolCall('grep', { pattern: 'x' }), null);
    assert.deepEqual(api.describeToolCall('Bash', { command: 'systemctl restart nginx', description: 'Restart nginx' }),
        { tool: 'Bash', title: 'Run a command', command: 'systemctl restart nginx', why: 'Restart nginx' });
    assert.equal(api.describeToolCall('bash', { command: 'rm -rf /tmp/x' }).command, 'rm -rf /tmp/x');
    const edit = api.describeToolCall('Edit', { file_path: '/etc/nginx/nginx.conf', old_string: 'a', new_string: 'b' });
    assert.equal(edit.command, '/etc/nginx/nginx.conf');
    assert.equal(edit.detail, '- a\n+ b');
    assert.equal(api.describeToolCall('edit', { path: '/x', edits: [{ oldText: '1', newText: '2' }] }).detail, '- 1\n+ 2');
    assert.equal(api.describeToolCall('Write', { file_path: '/x', content: 'hello' }).detail, 'hello');
    assert.match(api.describeToolCall('apply_patch', { command: '*** Begin Patch' }).command, /Begin Patch/);
    assert.equal(api.describeToolCall('mcp__db__query', { sql: 'DROP TABLE x' }).title, 'Use mcp__db__query');
    assert.match(api.describeToolCall('Bash', { command: 'x'.repeat(30000) }).command, /more characters\)$/);
});

test('chat requests are validated', () => {
    assert.equal(api.validateChat({ provider: 'deepseek', model: 'deepseek-flash', message: 'Hello' }), null);
    assert.equal(api.validateChat({ provider: 'deepseek', model: 'deepseek-v4-pro', message: 'Hello' }), null);
    assert.match(api.validateChat({ provider: 'deepseek', model: 'codex', message: 'Hello' }), /Choose DeepSeek/);
    assert.equal(api.validateChat({ message: 'hi' }), null);
    assert.match(api.validateChat({ provider: 'gpt', message: 'hi' }), /provider/);
    assert.match(api.validateChat({ message: '' }), /message/);
    assert.match(api.validateChat({ message: 'hi', sessionId: '../../etc' }), /sessionId/);
    assert.match(api.validateChat({ message: 'hi', model: '--danger' }), /model/);
    assert.equal(api.validateChat({ message: '--help', model: 'claude-opus-5-5' }), null);
    assert.match(api.validateChat({ message: 'hi', cwd: 'relative' }), /cwd/);
    assert.equal(api.claudeProjectDir('/opt/my-app').endsWith('/.claude/projects/-opt-my-app'), true);
});

test('nginx stub_status', () => {
    const text = 'Active connections: 301 \nserver accepts handled requests\n 9000 9000 52000 \nReading: 1 Writing: 24 Waiting: 276 \n';
    assert.deepEqual(api.parseStubStatus(text), { active: 301, accepts: 9000, handled: 9000, requests: 52000, reading: 1, writing: 24, waiting: 276 });
    assert.equal(api.parseStubStatus('<html>301 Moved Permanently</html>'), null);
});

test('Claude and Codex usage windows', () => {
    const now = Date.parse('2026-12-09T03:00:00Z');
    const claude = api.parseClaudeUsage({
        five_hour: { utilization: 47, utilization_precise: 46.3, resets_at: '2026-12-09T05:40:00+00:00' },
        seven_day: { utilization: 10, resets_at: '2026-12-15T06:00:00+00:00' },
        seven_day_opus: null,
        extra_usage: { is_enabled: false, spend_limit_reached: false },
    }, now);
    assert.deepEqual(claude.fiveHour, { percent: 46.3, resetsAt: '2026-12-09T05:40:00.000Z', windowMinutes: 300 });
    assert.equal(claude.weekly.percent, 10);
    assert.deepEqual(claude.weeklyModels, {});

    const codex = api.parseCodexRateLimits({
        plan_type: 'plus',
        primary: { used_percent: 80, window_minutes: 300, resets_at: Date.parse('2026-12-09T02:00:00Z') / 1000 },
        secondary: { used_percent: 33, window_minutes: 10080, resets_at: Date.parse('2026-12-12T00:00:00Z') / 1000 },
    }, now);
    assert.equal(codex.fiveHour.percent, 0, 'a window that already reset shows 0');
    assert.equal(codex.weekly.percent, 33);
    assert.equal(codex.plan, 'plus');
});

test('session titles match Claude Code and Codex', () => {
    const claude = api.claudeSessionInfo([
        { type: 'user', message: { content: '<command-name>/init</command-name>' } },
        { type: 'user', message: { content: 'first real prompt' } },
        { type: 'assistant', message: { model: 'claude-opus-5-5' } },
        { type: 'ai-title', aiTitle: 'Old title' },
        { type: 'ai-title', aiTitle: 'CLAUDE.md codebase documentation' },
        { type: 'assistant', message: { model: '<synthetic>' } },
        { type: 'last-prompt', lastPrompt: 'what else?' },
    ]);
    assert.deepEqual(claude, { title: 'CLAUDE.md codebase documentation', model: 'claude-opus-5-5', lastPrompt: 'what else?', cwd: null });
    assert.equal(api.claudeSessionInfo([{ type: 'ai-title', aiTitle: 'AI' }, { type: 'custom-title', customTitle: 'Mine' }]).title, 'Mine');
    assert.equal(api.claudeSessionInfo([{ type: 'user', message: { content: [{ type: 'text', text: 'hello\nthere' }] } }]).title, 'hello there');

    const codex = api.codexSessionInfo([
        { type: 'event_msg', payload: { type: 'user_message', message: 'fix the cache' } },
        { type: 'turn_context', payload: { model: 'gpt-6.2-sol', effort: 'high' } },
    ]);
    assert.deepEqual(codex, { model: 'gpt-6.2-sol', effort: 'high', firstPrompt: 'fix the cache' });
});

test('Claude and Codex processes from ps, without their children', () => {
    const ps = [
        '18535  8633  1200 pts/0    claude          claude',
        '33413 23662    30 ?        claude          /root/.local/bin/claude -p --output-format stream-json --resume cbdea7aa-ec3e-499a-970a-0a6cb6e1e1ac',
        '33500 33413     5 ?        claude          /root/.local/bin/claude --some-helper',
        '40000 23662    10 ?        codex           /root/.local/bin/codex exec resume --json 01a2589c-69e5-7181-a0d9-a3be42ab5d13 -',
        '41000     1    10 ?        bash            bash -c echo claude',
        '23662     1  9000 ?        node            /usr/bin/node /usr/local/lib/edge-api/edge-api.js',
    ].join('\n');
    const list = api.parsePs(ps);
    assert.deepEqual(list.map(p => [p.pid, p.provider, p.tty]), [[18535, 'claude', 'pts/0'], [33413, 'claude', '?'], [40000, 'codex', '?']]);
});

test('chat effort is passed to each CLI', () => {
    assert.deepEqual(api.chatCommand({ provider: 'claude', effort: 'high' }).args.slice(-2), ['--effort', 'high']);
    assert.ok(api.chatCommand({ provider: 'codex', effort: 'low' }).args.includes('model_reasoning_effort="low"'));
    assert.match(api.validateChat({ message: 'x', effort: 'huge' }), /effort must be/);
    assert.equal(api.validateChat({ message: 'x', effort: 'max' }), null);
});

test('Codex title from its first user message, skipping its own context', () => {
    const info = api.codexSessionInfo([
        { type: 'codex-user', text: '<environment_context>\n<cwd>/opt</cwd>' },
        { type: 'codex-user', text: 'hello' },
    ]);
    assert.equal(info.firstPrompt, 'hello');
});

test('a session remembers the folder it was started in', () => {
    const info = api.claudeSessionInfo([
        { type: 'user', cwd: '/var/lib/postgresql', message: { content: 'check replication' } },
        { type: 'assistant', cwd: '/tmp', message: { model: 'claude-opus-5-5' } },
    ]);
    assert.equal(info.cwd, '/var/lib/postgresql');
});

test('report hooks add keys and merge objects without replacing the core', () => {
    const report = { host: { hostname: 'x' }, services: { nginx: 'active' }, cache: null };
    const merged = api.mergeReport(report, [
        { name: 'media', value: { media: { linkExpiry: 'enforce' }, services: { 'media-vod': 'active' }, cache: { usedBytes: 5 }, host: 'nope' } },
        { name: 'broken', error: 'output is not JSON' },
    ]);
    assert.deepEqual(merged.services, { nginx: 'active', 'media-vod': 'active' });
    assert.deepEqual(merged.media, { linkExpiry: 'enforce' });
    assert.deepEqual(merged.cache, { usedBytes: 5 });
    assert.deepEqual(merged.host, { hostname: 'x' });
    assert.deepEqual(merged.hookErrors, { broken: 'output is not JSON' });
});

test('IPv4-mapped addresses match the allow list', () => {
    assert.equal(api.normalizeIp('::ffff:204.168.236.110'), '204.168.236.110');
});

test('folder listing', async () => {
    const fsx = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const root = fsx.mkdtempSync(path.join(os.tmpdir(), 'aisystem-'));
    fsx.mkdirSync(path.join(root, 'repo', '.git'), { recursive: true });
    fsx.mkdirSync(path.join(root, '.hidden'));
    fsx.writeFileSync(path.join(root, 'file.txt'), 'x');
    const listing = await api.listDirs(root);
    assert.deepEqual(listing.dirs.map(d => [d.name, d.git, d.hidden]), [['repo', true, false], ['.hidden', false, true]]);
    assert.equal(listing.parent, path.dirname(listing.path));
    assert.equal(await api.listDirs(path.join(root, 'file.txt')), null);
    fsx.rmSync(root, { recursive: true });
});

test('login output: link, Codex one-time code, and the Claude code prompt', () => {
    const claude = api.loginHints('Opening browser to sign in…\nIf the browser didn\'t open, visit:\nhttps://claude.ai/oauth/authorize?code=true&x=1\nPaste code here if prompted > ');
    assert.deepEqual(claude, { url: 'https://claude.ai/oauth/authorize?code=true&x=1', code: null, waitingForCode: true });
    const codex = api.loginHints('1. Open this link\n   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\n2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\n   \x1b[94mRLN5-SNBRA\x1b[0m');
    assert.deepEqual(codex, { url: 'https://auth.openai.com/codex/device', code: 'RLN5-SNBRA', waitingForCode: false });
});

test('only a single word goes to a waiting Claude login as its code', () => {
    assert.equal(api.isLoginCode('aBcD1234efGH5678#state-xyz'), true);
    assert.equal(api.isLoginCode('check the disk please'), false);
    assert.equal(api.isLoginCode('/login'), false);
    assert.equal(api.isLoginCode('short'), false);
});

test('POST /auth body', () => {
    assert.equal(api.validateAuthBody({ claudeOauthToken: 'sk-ant-oat01-' + 'a'.repeat(40) }), null);
    assert.equal(api.validateAuthBody({ claudeOauthToken: null }), null);
    assert.match(api.validateAuthBody({ claudeOauthToken: 'hello' }), /setup-token/);
    assert.match(api.validateAuthBody({}), /Send/);
    assert.equal(api.validateAuthBody({ codexAuthJson: { tokens: { access_token: 'x' } } }), null);
    assert.match(api.validateAuthBody({ codexAuthJson: { foo: 1 } }), /auth.json/);
});

test('versions compare as numbers', () => {
    assert.ok(api.compareVersions('1.10.0', '1.9.0') > 0);
    assert.ok(api.compareVersions('v1.0.1', '1.0.0') > 0);
    assert.equal(api.compareVersions('1.2', '1.2.0'), 0);
    assert.ok(api.compareVersions('1.0.0', '2.0.0') < 0);
});

test('command requests are validated', () => {
    assert.equal(api.validateExec({ command: 'cd /opt/x && ./update.sh' }), null);
    assert.equal(api.validateExec({ command: 'ls', cwd: '/opt', timeoutSeconds: 600 }), null);
    assert.match(api.validateExec({}), /command/);
    assert.match(api.validateExec({ command: '   ' }), /command/);
    assert.match(api.validateExec({ command: 'a\0b' }), /command/);
    assert.match(api.validateExec({ command: 'ls', cwd: 'opt' }), /cwd/);
    assert.match(api.validateExec({ command: 'ls', timeoutSeconds: 0 }), /timeoutSeconds/);
    assert.match(api.validateExec({ command: 'ls', timeoutSeconds: 1.5 }), /timeoutSeconds/);
});

test('a command runs from a file, never on the systemd-run line', () => {
    const args = api.execUnitArgs('6961ef65-e575-437a-b21f-9126d0e625a0', '/var/lib/aisystem/exec/x', '/opt/my dir', 60);
    assert.ok(args.includes('--unit=aisystem-exec-6961ef65-e575-437a-b21f-9126d0e625a0'));
    assert.ok(args.includes('--property=RuntimeMaxSec=60'));
    assert.deepEqual(args.slice(-4), ['/opt/my dir', '/var/lib/aisystem/exec/x/command.sh', '/var/lib/aisystem/exec/x/log', '/var/lib/aisystem/exec/x/exit']);
});

test('command output is read line by line', () => {
    const os = require('node:os'), fs = require('node:fs'), path = require('node:path');
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'exec-')), 'log');
    fs.writeFileSync(file, 'one\nprogress 10%\rprogress 90%\r\n\x1b[32mgreen\x1b[0m\nhalf ✓');
    const first = api.readLogLines(file, 0, false);
    assert.deepEqual(first.lines, ['one', 'progress 90%', 'green'], 'the unfinished last line waits');
    fs.appendFileSync(file, ' done\n');
    const second = api.readLogLines(file, first.offset, false);
    assert.deepEqual(second.lines, ['half ✓ done']);
    fs.appendFileSync(file, 'no newline at the end');
    assert.deepEqual(api.readLogLines(file, second.offset, true).lines, ['no newline at the end'], 'the final read takes everything');
    assert.deepEqual(api.readLogLines(file, fs.statSync(file).size, true).lines, []);
});

test('unit state: missing, stopped and running services', () => {
    assert.deepEqual(api.parseUnitState('LoadState=not-found\nActiveState=inactive\n'), { installed: false, up: false });
    assert.deepEqual(api.parseUnitState('LoadState=loaded\nActiveState=failed\n'), { installed: true, up: false });
    assert.deepEqual(api.parseUnitState('LoadState=loaded\nActiveState=active\n'), { installed: true, up: true });
});

test('service families: failed or enabled-but-stopped units are down, disabled ones are not', () => {
    const units = api.parseUnitList([
        'Id=php8.3-fpm.service\nLoadState=loaded\nActiveState=inactive\nUnitFileState=enabled',
        'Id=apache2.service\nLoadState=loaded\nActiveState=inactive\nUnitFileState=disabled',
        'Id=mysql.service\nLoadState=masked\nActiveState=inactive\nUnitFileState=masked',
        'Id=postgresql@16-main.service\nLoadState=loaded\nActiveState=failed\nUnitFileState=enabled-runtime',
        'Id=mariadb.service\nLoadState=loaded\nActiveState=active\nUnitFileState=enabled',
    ].join('\n\n'));
    assert.deepEqual(units.map(u => u.unit), ['php8.3-fpm.service', 'apache2.service', 'postgresql@16-main.service', 'mariadb.service']);
    assert.equal(api.familyState([units[0]]).up, false, 'enabled but stopped');
    assert.deepEqual(api.familyState([units[1]]), { installed: true, up: true, units: [units[1]] }, 'switched off on purpose');
    assert.equal(api.familyState([units[2]]).up, false, 'failed');
    assert.equal(api.familyState([units[3]]).up, true);
    assert.deepEqual(api.familyState([]), { installed: false, up: true, units: [] });
});

test('pi chat commands', () => {
    const fresh = api.chatCommand({ provider: 'pi', message: 'hi' });
    assert.deepEqual(fresh.args, ['--mode', 'json', '--model', 'deepseek/deepseek-flash', '--extension', fresh.args[5]]);
    assert.ok(!fresh.args.includes('hi'), 'the message goes to stdin');
    const resumed = api.chatCommand({ provider: 'pi', message: 'hi', model: 'deepseek/deepseek-v4-pro', effort: 'low',
        sessionId: '01a26803-0614-72d0-9c7b-92a62fe94f77', sessionFile: '/root/.pi/agent/sessions/--opt--/t_01a26803-0614-72d0-9c7b-92a62fe94f77.jsonl' });
    assert.deepEqual(resumed.args.slice(2, 8), ['--model', 'deepseek/deepseek-v4-pro', '--thinking', 'low', '--session', '/root/.pi/agent/sessions/--opt--/t_01a26803-0614-72d0-9c7b-92a62fe94f77.jsonl']);
    assert.equal(api.validateChat({ provider: 'pi', message: 'x', model: 'deepseek/deepseek-flash', effort: 'off' }), null);
    assert.match(api.validateChat({ provider: 'gemini', message: 'x' }), /provider/);
    assert.equal(api.sessionIdFromEvent('pi', { type: 'session', version: 3, id: '01a26803-0614-72d0-9c7b-92a62fe94f77', cwd: '/opt' }), '01a26803-0614-72d0-9c7b-92a62fe94f77');
    assert.equal(api.sessionIdFromEvent('pi', { type: 'agent_start' }), null);
});

test('pi session info', () => {
    const info = api.piSessionInfo([
        { type: 'session', version: 3, id: '01a26803-0614-72d0-9c7b-92a62fe94f77', cwd: '/opt/x' },
        { type: 'model_change', provider: 'deepseek', modelId: 'deepseek-flash' },
        { type: 'thinking_level_change', thinkingLevel: 'off' },
        { type: 'message', message: { role: 'user', content: 'why is   nginx down' } },
        { type: 'message', message: { role: 'assistant', provider: 'deepseek', model: 'deepseek-v4-pro', content: '' } },
    ]);
    assert.deepEqual(info, { id: '01a26803-0614-72d0-9c7b-92a62fe94f77', cwd: '/opt/x', title: 'why is nginx down', model: 'deepseek/deepseek-v4-pro', effort: 'off' });
    assert.equal(api.piSessionInfo([{ type: 'session_info', name: 'Named' }, { type: 'message', message: { role: 'user', content: 'first' } }]).title, 'Named');
});

test('pi model list', () => {
    const list = api.parsePiModels('provider  model            context  max-out  thinking  images\ndeepseek  deepseek-flash   1M       384K     yes       yes   \ndeepseek  deepseek-v4-pro  1M       384K     yes       no\nmock      mock-flash  128K     16.4K    no        no    \n');
    assert.deepEqual(list.map(m => [m.id, m.efforts.length > 0]), [['deepseek/deepseek-flash', true], ['deepseek/deepseek-v4-pro', true], ['mock/mock-flash', false]]);
    assert.equal(api.parseCliVersion('2.1.337 (Claude Code)'), '2.1.337');
    assert.equal(api.parseCliVersion('codex-cli 0.175.0'), '0.175.0');
});

test('pi api keys', () => {
    assert.equal(api.validateAuthBody({ apiKeys: { deepseek: 'sk-0123456789abcdef' } }), null);
    assert.equal(api.validateAuthBody({ apiKeys: { deepseek: null } }), null);
    assert.match(api.validateAuthBody({ apiKeys: { nope: 'sk-0123456789' } }), /unknown provider/);
    assert.match(api.validateAuthBody({ apiKeys: { deepseek: 'has space in it' } }), /must be the API key/);
});

test('pi keys from the request header', () => {
    assert.deepEqual(api.piKeysFromHeader('{"deepseek":" sk-0123456789abcdef "}'), { DEEPSEEK_API_KEY: 'sk-0123456789abcdef' });
    assert.deepEqual(api.piKeysFromHeader('{"nope":"sk-0123456789","deepseek":"short"}'), {});
    assert.deepEqual(api.piKeysFromHeader('not json'), {});
    assert.deepEqual(api.piKeysFromHeader(undefined), {});
});

test('pi processes', () => {
    const ps = api.parsePs('  100     1    30 ?        node     node /root/.nvm/versions/node/v26.3.1/bin/pi --mode json --model deepseek/deepseek-flash\n'
        + '  101     1    30 pts/0    pip      /usr/bin/pip install x\n');
    assert.deepEqual(ps.map(p => [p.pid, p.provider]), [[100, 'pi']]);
});

test('a chat run buffer replays to a late listener, then streams live', () => {
    const { EventEmitter } = require('node:events');
    const listener = () => Object.assign(new EventEmitter(), { out: '', writableEnded: false, destroyed: false,
        write(s) { this.out += s; }, end() { this.writableEnded = true; } });
    const buf = api.createRunBuffer();
    const first = listener();
    buf.listen(first);
    buf.push('{"type":"edge_api_run"}');
    first.emit('close'); // the page reloaded: the run goes on
    buf.push('{"type":"assistant"}');
    const late = listener();
    buf.listen(late);
    assert.equal(late.out, '{"type":"edge_api_run"}\n{"type":"assistant"}\n');
    buf.push('{"type":"edge_api_exit"}');
    buf.end();
    assert.equal(first.out, '{"type":"edge_api_run"}\n');
    assert.ok(late.out.endsWith('{"type":"edge_api_exit"}\n') && late.writableEnded);
    const after = listener();
    buf.listen(after);
    assert.ok(after.writableEnded && after.out.split('\n').length === 4);
});

test('a Claude project folder linked under a second name is listed once', () => {
    const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-home-'));
    const projects = path.join(home, '.claude', 'projects');
    fs.mkdirSync(path.join(projects, '-opt-app'), { recursive: true });
    fs.writeFileSync(path.join(projects, '-opt-app', '11111111-2222-4333-8444-555555555555.jsonl'), '');
    fs.symlinkSync(path.join(projects, '-opt-app'), path.join(projects, '-opt-moved-app'));
    const out = require('node:child_process').execFileSync(process.execPath, ['-e',
        `require(${JSON.stringify(path.resolve(__dirname, '../server-api.js'))}).claudeSessionFiles(null).then(f => console.log(f.length))`],
        { env: { ...process.env, HOME: home } });
    fs.rmSync(home, { recursive: true, force: true });
    assert.equal(out.toString().trim(), '1');
});

test('stopping a CLI also finds the commands it started, however deep', () => {
    const ps = ' 100 1\n 200 100\n 300 200\n 400 1\n 500 300\n';
    assert.deepEqual(api.descendants(ps, 100).sort(), [200, 300, 500]);
    assert.deepEqual(api.descendants(ps, 400), []);
});

test('a replay keeps the event but not the base64 pictures in it', () => {
    const buf = api.createRunBuffer();
    const big = JSON.stringify({ type: 'message_end', message: { content: [{ type: 'image', data: 'A'.repeat(70000) }, { type: 'text', text: 'hi' }] } });
    buf.push(big);
    let out = '';
    buf.listen({ write: s => { out += s; }, end() {}, on() {}, writableEnded: false, destroyed: false });
    const ev = JSON.parse(out.trim());
    assert.equal(ev.message.content[0].data, '');
    assert.equal(ev.message.content[1].text, 'hi');
});
