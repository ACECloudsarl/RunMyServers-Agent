#!/usr/bin/env node
'use strict';

// aiSystem server API: health report, and chat with Claude Code, Codex or Pi running on
// this server as root, in any folder. The same service runs on every kind of server
// (CDN edge, storage, database); server-specific report data comes from hook scripts
// in /etc/aisystem/report.d/. Installed by install.sh as aisystem-api.service.
//
// Two ways in, both limited to the homepage:
//   - HTTPS on a TCP port (default 9898): only addresses in config "allow" are served.
//   - A Unix socket for a local nginx (www-data) that proxies it, for example
//     https://<edge>/_edge/v1/ on CDN edges. nginx adds a secret header from a
//     root-only file, so other local users cannot use the socket.
// Routes are served under /v1/ and, for the nginx route, /_edge/v1/.
//
//   GET  /v1/report                       health: CPU, memory, disks, network, services, + hooks
//   GET  /v1/usage                        Claude and Codex 5-hour and weekly limits
//   GET  /v1/models                       models and effort levels for the chat picker
//   GET  /v1/processes                    every running Claude/Codex process (API, terminal, other)
//   GET  /v1/dirs?path=/opt               folders, for picking a session's working folder
//   GET  /v1/projects                     folders that have sessions, plus suggested folders
//   POST /v1/chat                         {provider: claude|codex|pi, message, sessionId?, cwd?, model?, effort?, partial?}
//                                         -> the CLI's newline-delimited JSON events, streamed
//   GET  /v1/chat/attach?runId=|sessionId= a running chat's stream again: everything so far, then live
//   POST /v1/chat/stop                    {runId}, {sessionId} or {pid}
//   POST /v1/chat/mode                    {mode: manual|auto} the approval mode of every chat running here, now
//   POST /v1/chat/approve                 {runId, id, decision: approve|deny, reason?} answers an approval
//                                         asked in a chat started with approval "manual" (see Approvals)
//   GET  /v1/sessions?provider=claude[&cwd=/opt/x]   all sessions, or one folder's
//   GET  /v1/sessions/<id>?provider=claude&limit=500
//   GET  /v1/clis[?check=1]               installed and newest versions of the CLIs, auto-update state
//   POST /v1/clis/update                  {clis?: [...]} update the CLIs now, output streamed

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const crypto = require('node:crypto');
const { stripVTControlCharacters } = require('node:util');
const { spawn, execFile } = require('node:child_process');
const { sendScreenshot } = require('./scripts/deepseek-screenshots.js');

const CONFIG_DIR = process.env.AISYSTEM_CONFIG_DIR || '/etc/aisystem';
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const SECRET_FILE = path.join(CONFIG_DIR, 'secret');
const REPORT_HOOKS = path.join(CONFIG_DIR, 'report.d');
const SOCKET = process.env.AISYSTEM_SOCKET || '/run/aisystem/api.sock';
const RESTART_FLAG = path.join(path.dirname(SOCKET), 'restart-requested');
const APPROVAL_SOCKET = process.env.AISYSTEM_APPROVAL_SOCKET || path.join(path.dirname(SOCKET), 'approval.sock');
const APPROVAL_WAIT_MS = 60 * 60 * 1000; // an approval nobody answers is denied after an hour
const SELF_DIR = __dirname;
const HOME = os.homedir();
const MAX_RUN_SECONDS = 4 * 3600;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_CHAT_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const CHAT_ATTACHMENT_DIR = '/var/lib/aisystem/chat-attachments';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLI_DIRS = ['/root/.local/bin', '/usr/local/bin', '/usr/bin', '/bin'];
const PRIVATE_NODE_DIR = '/var/lib/aisystem/node/bin';
const PRIVATE_CLI_DIR = '/var/lib/aisystem/clis/bin';
const DEFAULT_CONFIG = {
    allow: ['204.168.236.110'],   // addresses served on the TCP port
    port: 9898,                   // 0 = socket only
    bind: '0.0.0.0',
    tlsCert: path.join(CONFIG_DIR, 'tls', 'cert.pem'),
    tlsKey: path.join(CONFIG_DIR, 'tls', 'key.pem'),
    defaultCwd: '/opt',           // chat folder when none is given
    services: [],                 // systemd units whose state the report shows
    suggestedDirs: ['/opt', '/srv', '/var/www', '/root', '/etc'],
};
let config = { ...DEFAULT_CONFIG };

function loadConfig() {
    try {
        config = { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) };
    } catch (error) {
        if (error.code !== 'ENOENT') throw new Error(`${CONFIG_FILE}: ${error.message}`);
        config = { ...DEFAULT_CONFIG };
    }
    return config;
}
// Claude Code tools that run without asking: the API has no one to ask.
// The agent CLIs: Claude Code and Codex for real work, Pi (a minimal harness on a cheap
// API model such as DeepSeek Flash) for quick lookups and easy tasks.
const PROVIDERS = ['claude', 'codex', 'pi', 'deepseek'];
const DEEPSEEK_INSTALL = '/var/lib/aisystem/deepseek-cli';
const DEEPSEEK_HOME = '/var/lib/aisystem/deepseek-harness';
const DEEPSEEK_TRANSCRIPTS = path.join(DEEPSEEK_HOME, 'transcripts');
const DEEPSEEK_MODELS = { 'deepseek-flash': 'DeepSeek Flash', 'deepseek-v4-pro': 'DeepSeek Pro' };
const CLI_NAMES = { claude: 'Claude Code', codex: 'Codex', pi: 'Pi', deepseek: 'DeepSeek Harness' };
const CLI_PACKAGES = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex', pi: '@earendil-works/pi-coding-agent' };
const PI_DEFAULT_MODEL = 'deepseek/deepseek-flash';
const CLAUDE_TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'WebFetch', 'WebSearch',
    'NotebookEdit', 'TodoWrite', 'Task'];

// ---------------------------------------------------------------------------
// Small helpers

function run(file, args, timeout = 5000, env = process.env) {
    return new Promise(resolve => {
        execFile(file, args, { timeout, env, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
            resolve({ ok: !error, stdout: String(stdout || ''), stderr: String(stderr || '') });
        });
    });
}

async function readText(file) {
    try {
        return await fsp.readFile(file, 'utf8');
    } catch {
        return null;
    }
}

function findCli(name, dirs = CLI_DIRS) {
    for (const dir of dirs) {
        const candidate = path.join(dir, name);
        try {
            fs.accessSync(candidate, fs.constants.X_OK);
            return candidate;
        } catch {}
    }
    return null;
}

// Claude Code and Codex can be installed in many places (the native installer, npm with or
// without nvm, an older ~/.claude/local install, another user's home), and a systemd service
// does not get a login shell's PATH. Look in all of them; config "cliPaths" can force one.
const AGENT_CLI_CACHE_MS = 5 * 60 * 1000;
const agentCliCache = new Map();

function nvmBinDirs(home) {
    const root = path.join(home, '.nvm', 'versions', 'node');
    let versions = [];
    try { versions = fs.readdirSync(root); } catch {}
    const key = v => v.replace(/^v/, '').split('.').map(n => n.padStart(5, '0')).join('.');
    return versions.sort((x, y) => key(y).localeCompare(key(x))).map(v => path.join(root, v, 'bin'));
}

function agentCliDirs() {
    const homes = [HOME];
    try { for (const user of fs.readdirSync('/home')) homes.push(path.join('/home', user)); } catch {}
    const dirs = [...CLI_DIRS];
    for (const home of homes) {
        dirs.push(path.join(home, '.local', 'bin'), path.join(home, '.claude', 'local'),
            path.join(home, '.npm-global', 'bin'), path.join(home, '.bun', 'bin'), path.join(home, '.volta', 'bin'),
            ...nvmBinDirs(home));
    }
    dirs.push('/snap/bin', '/usr/local/share/npm-global/bin', '/opt/homebrew/bin', PRIVATE_CLI_DIR);
    return [...new Set(dirs)];
}

function loginShellLookup(name) {
    for (const flags of ['-lc', '-ic']) {
        try {
            const out = require('node:child_process').execFileSync('bash', [flags, `command -v ${name}`],
                { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'], env: { HOME, PATH: process.env.PATH || '/usr/bin:/bin' } });
            const found = out.trim().split('\n').pop();
            if (found && path.isAbsolute(found)) {
                fs.accessSync(found, fs.constants.X_OK);
                return found;
            }
        } catch {}
    }
    return null;
}

function findAgentCli(name) {
    if (name === 'deepseek') return findCli('dsh', [path.join(DEEPSEEK_INSTALL, 'node_modules', '.bin')]);
    const forced = config.cliPaths?.[name];
    if (forced) return findCli(path.basename(forced), [path.dirname(forced)]);
    const hit = agentCliCache.get(name);
    if (hit && Date.now() - hit.at < AGENT_CLI_CACHE_MS && (!hit.path || fs.existsSync(hit.path))) return hit.path;
    const found = findCli(name, agentCliDirs()) || loginShellLookup(name);
    agentCliCache.set(name, { at: Date.now(), path: found });
    return found;
}

// PATH for the CLIs: their own folders first, so an npm/nvm install finds its "node".
function agentPath(bin) {
    const dirs = PROVIDERS.map(findAgentCli).filter(Boolean).map(p => path.dirname(p));
    if (bin && path.dirname(bin) === PRIVATE_CLI_DIR) dirs.unshift(PRIVATE_NODE_DIR, PRIVATE_CLI_DIR);
    return [...new Set([...dirs, ...CLI_DIRS, ...(process.env.PATH || '').split(':').filter(Boolean)])].join(':');
}

function sendJson(res, status, body) {
    const data = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) });
    res.end(data);
}

async function readBody(req) {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) throw Object.assign(new Error('Request body too large.'), { status: 413 });
        chunks.push(chunk);
    }
    if (!chunks.length) return {};
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        throw Object.assign(new Error('Body must be JSON.'), { status: 400 });
    }
}

// ---------------------------------------------------------------------------
// Report

function parseProcStat(text) {
    const [, ...fields] = text.split('\n')[0].trim().split(/\s+/);
    const values = fields.map(Number);
    const idle = values[3] + (values[4] || 0);
    return { total: values.reduce((a, b) => a + b, 0), idle, iowait: values[4] || 0 };
}

function parseNetDev(text) {
    const result = {};
    for (const line of text.split('\n').slice(2)) {
        const [name, data] = line.split(':');
        if (!data || name.trim() === 'lo') continue;
        const f = data.trim().split(/\s+/).map(Number);
        result[name.trim()] = { rxBytes: f[0], txBytes: f[8] };
    }
    return result;
}

function parseDiskStats(text) {
    const result = {};
    for (const line of text.split('\n')) {
        const f = line.trim().split(/\s+/);
        if (f.length < 14 || !/^(nvme\d+n\d+|sd[a-z]+|vd[a-z]+|md\d+)$/.test(f[2])) continue;
        result[f[2]] = { readBytes: Number(f[5]) * 512, writeBytes: Number(f[9]) * 512, busyMs: Number(f[12]) };
    }
    return result;
}

function parseMeminfo(text) {
    const kb = key => Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(text)?.[1] || 0) * 1024;
    return {
        totalBytes: kb('MemTotal'), availableBytes: kb('MemAvailable'),
        swapTotalBytes: kb('SwapTotal'), swapFreeBytes: kb('SwapFree'),
    };
}

const SIZE_UNITS = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 };
const TIME_UNITS = { ms: 0.001, s: 1, m: 60, h: 3600, d: 86400, w: 604800, M: 2592000, y: 31536000 };

// The proxy_cache_path zones in nginx.conf and conf.d: path, max_size, inactive.
function parseCacheZones(text) {
    const zones = [];
    for (const match of text.matchAll(/^\s*proxy_cache_path\s+(\S+)([^;]*);/gm)) {
        const options = match[2];
        const zone = /keys_zone=([^:\s]+)/.exec(options)?.[1];
        const size = /\smax_size=(\d+)([kmgt]?)\b/i.exec(options);
        const inactive = /\sinactive=([0-9a-zA-Z]+)/.exec(options)?.[1];
        let inactiveSeconds = 600;
        if (inactive) {
            inactiveSeconds = 0;
            for (const [, value, unit] of inactive.matchAll(/(\d+)(ms|[smhdwMy]?)/g)) {
                inactiveSeconds += Number(value) * TIME_UNITS[unit || 's'];
            }
        }
        zones.push({
            zone, path: match[1],
            maxBytes: size ? Number(size[1]) * SIZE_UNITS[size[2].toLowerCase()] : null,
            inactiveSeconds: Math.round(inactiveSeconds),
        });
    }
    return zones;
}

async function filesystem(mount) {
    try {
        const s = await fsp.statfs(mount);
        return {
            mount, sizeBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize,
            usedPercent: Math.round(1000 * (1 - s.bavail / s.blocks)) / 10,
        };
    } catch {
        return null;
    }
}

async function nvmeHealth() {
    const nvme = findCli('nvme') || ((await run('sh', ['-c', 'command -v nvme'])).stdout.trim() || null);
    if (!nvme) return null;
    const devices = (await fsp.readdir('/dev').catch(() => [])).filter(name => /^nvme\d+$/.test(name));
    const result = {};
    for (const device of devices) {
        const out = await run(nvme, ['smart-log', '-o', 'json', `/dev/${device}`]);
        if (!out.ok) continue;
        try {
            const s = JSON.parse(out.stdout);
            const kelvin = s.temperature ?? s.composite_temperature;
            result[device] = {
                criticalWarning: s.critical_warning, temperatureC: kelvin ? kelvin - 273 : null,
                percentageUsed: s.percent_used ?? s.percentage_used, mediaErrors: s.media_errors,
                availableSpare: s.avail_spare ?? s.available_spare,
            };
        } catch {}
    }
    return result;
}

function pm2Listening(socketPath) {
    return new Promise(resolve => {
        const socket = net.createConnection(socketPath);
        const finish = connected => { socket.destroy(); resolve(connected); };
        socket.once('connect', () => finish(true));
        socket.once('error', () => finish(false));
        socket.setTimeout(500, () => finish(false));
    });
}

function findPm2() {
    return findCli('pm2', [...CLI_DIRS, path.dirname(process.execPath), ...nvmBinDirs(HOME)]);
}

async function pm2ProcessList() {
    const pm2 = findPm2();
    const pm2Home = process.env.PM2_HOME || path.join(HOME, '.pm2');
    if (!pm2 || !await pm2Listening(path.join(pm2Home, 'rpc.sock'))) return null;
    const env = { ...process.env, PATH: [path.dirname(pm2), path.dirname(process.execPath), process.env.PATH || '/usr/bin:/bin'].join(path.delimiter) };
    const out = await run(pm2, ['jlist'], 5000, env);
    if (!out.ok) return null;
    try {
        const apps = JSON.parse(out.stdout);
        return Array.isArray(apps) ? apps : null;
    } catch {
        return null;
    }
}

async function pm2Apps() {
    const apps = await pm2ProcessList();
    return apps?.map(app => ({
        id: app.pm_id, name: app.name, status: app.pm2_env?.status, restarts: app.pm2_env?.restart_time,
        uptimeSince: app.pm2_env?.pm_uptime ? new Date(app.pm2_env.pm_uptime).toISOString() : null,
        memoryBytes: app.monit?.memory, cpuPercent: app.monit?.cpu,
    })) ?? null;
}

async function readPm2Log(file) {
    const handle = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
        const stats = await handle.stat();
        if (!stats.isFile()) return null;
        const start = Math.max(0, stats.size - 16 * 1024);
        const buffer = Buffer.alloc(stats.size - start);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
        const data = buffer.subarray(0, bytesRead);
        const lines = [];
        // Skip a partial first line when reading only the tail of a large file.
        let offset = start > 0 ? data.indexOf(10) + 1 : 0;
        while (offset < data.length) {
            const newline = data.indexOf(10, offset);
            const end = newline === -1 ? data.length : newline;
            const text = stripVTControlCharacters(data.toString('utf8', offset, end)).replace(/\r$/, '');
            lines.push({ offset: start + offset, text: text.length > 2000 ? text.slice(0, 2000) + '…' : text });
            offset = end + 1;
        }
        return { version: `${stats.dev}:${stats.ino}`, size: stats.size, updatedAt: stats.mtimeMs, lines: lines.slice(-120) };
    } finally {
        await handle.close();
    }
}

async function pm2Logs(apps) {
    // File paths come from PM2's own configuration, never the API request.
    const files = new Map();
    for (const app of apps) {
        for (const [kind, file] of [['out', app.pm2_env?.pm_out_log_path], ['err', app.pm2_env?.pm_err_log_path]]) {
            if (typeof file !== 'string' || !path.isAbsolute(file) || file === '/dev/null') continue;
            if (!files.has(file)) files.set(file, { names: new Set(), kinds: new Set() });
            const { names, kinds } = files.get(file);
            names.add(app.name);
            kinds.add(kind);
        }
    }
    let unreadable = 0;
    const streams = await Promise.all([...files].map(async ([file, { names, kinds }]) => {
        try {
            const result = await readPm2Log(file);
            if (!result) return null;
            return {
                id: crypto.createHash('sha256').update(file).digest('hex'),
                name: [...names].join(', '),
                kind: kinds.size > 1 ? 'log' : [...kinds][0],
                ...result,
            };
        } catch (error) {
            if (error.code !== 'ENOENT') unreadable++;
            return null;
        }
    }));
    return { streams: streams.filter(Boolean).sort((a, b) => a.updatedAt - b.updatedAt), unreadable };
}

function parseStubStatus(text) {
    const active = /Active connections:\s*(\d+)/.exec(text);
    const totals = /\n\s*(\d+)\s+(\d+)\s+(\d+)\s*\n/.exec(text);
    const states = /Reading:\s*(\d+)\s+Writing:\s*(\d+)\s+Waiting:\s*(\d+)/.exec(text);
    if (!active || !totals || !states) return null;
    return { active: +active[1], accepts: +totals[1], handled: +totals[2], requests: +totals[3],
        reading: +states[1], writing: +states[2], waiting: +states[3] };
}

// `systemctl show` output: whether the unit exists and is running.
function parseUnitState(text) {
    const value = key => new RegExp(`^${key}=(.*)$`, 'm').exec(text || '')?.[1];
    return { installed: value('LoadState') === 'loaded', up: ['active', 'reloading'].includes(value('ActiveState')) };
}

const unitState = async unit => parseUnitState((await run('systemctl', ['show', '-p', 'LoadState', '-p', 'ActiveState', unit])).stdout);

// More services the dashboard's Watch mode rules can wake on, by family. Patterns match unit files
// (list-unit-files) and loaded instances (list-units, e.g. postgresql@16-main.service).
const SERVICE_FAMILIES = {
    apache: ['apache2.service', 'httpd.service'],
    mysql: ['mysql.service', 'mariadb.service', 'mysqld.service'],
    postgresql: ['postgresql.service', 'postgresql@*.service', 'postgresql-*.service'],
    phpfpm: ['php*-fpm.service', 'php-fpm.service'],
};
const ENABLED_STATES = new Set(['enabled', 'enabled-runtime', 'indirect', 'generated', 'linked', 'linked-runtime', 'alias']);

// `systemctl show -p Id -p LoadState -p ActiveState -p UnitFileState a b …`: one block per unit, blank line between.
function parseUnitList(text) {
    return (text || '').split(/\n\s*\n/).map(block => {
        const value = key => new RegExp(`^${key}=(.*)$`, 'm').exec(block)?.[1] ?? '';
        const unit = value('Id');
        if (!unit || value('LoadState') !== 'loaded') return null; // not-found or masked: nothing to be down
        const active = value('ActiveState');
        return { unit, running: ['active', 'reloading', 'activating'].includes(active), failed: active === 'failed', enabled: ENABLED_STATES.has(value('UnitFileState')) };
    }).filter(Boolean);
}

// A family is down when one of its units failed, or starts at boot but is not running. A unit that is
// switched off on purpose (disabled and stopped) is not a problem.
function familyState(units) {
    return { installed: units.length > 0, up: !units.some(u => u.failed || (u.enabled && !u.running)), units };
}

async function serviceFamilies() {
    const patterns = Object.values(SERVICE_FAMILIES).flat();
    const [files, loaded] = await Promise.all([
        run('systemctl', ['list-unit-files', '--type=service', '--no-legend', '--plain', '--no-pager', ...patterns]),
        run('systemctl', ['list-units', '--all', '--type=service', '--no-legend', '--plain', '--no-pager', ...patterns]),
    ]);
    const names = [...new Set([files.stdout, loaded.stdout].join('\n').split('\n').map(l => l.trim().split(/\s+/)[0])
        .filter(n => n && n.endsWith('.service') && !n.endsWith('@.service')))].slice(0, 60);
    const units = names.length ? parseUnitList((await run('systemctl', ['show', '-p', 'Id', '-p', 'LoadState', '-p', 'ActiveState', '-p', 'UnitFileState', ...names])).stdout) : [];
    const match = (unit, pattern) => new RegExp('^' + pattern.replace(/[.]/g, '\\.').replace(/\*/g, '.*') + '$').test(unit);
    return Object.fromEntries(Object.entries(SERVICE_FAMILIES).map(([id, list]) =>
        [id, familyState(units.filter(u => list.some(p => match(u.unit, p))))]));
}

// The services the homepage watches. `installed: false` means there is nothing to be down.
async function serviceChecks() {
    const pm2Home = process.env.PM2_HOME || path.join(HOME, '.pm2');
    const [nginx, redisServer, redis, pm2Unit, pm2Up, families] = await Promise.all([
        unitState('nginx.service'), unitState('redis-server.service'), unitState('redis.service'),
        unitState(`pm2-${os.userInfo().username}.service`), pm2Listening(path.join(pm2Home, 'rpc.sock')),
        serviceFamilies().catch(() => ({})),
    ]);
    // PM2 counts as installed once it has been used (a home folder) or set to start at boot.
    const pm2Cli = findPm2();
    return {
        nginx,
        pm2: { installed: pm2Up || pm2Unit.installed || Boolean(pm2Cli && fs.existsSync(pm2Home)), up: pm2Up },
        redis: { installed: redisServer.installed || redis.installed, up: redisServer.up || redis.up },
        ...families,
    };
}

// stub_status is served on 443 to 127.0.0.1 (port 80 only redirects).
async function nginxStatus() {
    return new Promise(resolve => {
        const req = https.get({ host: '127.0.0.1', port: 443, path: '/nginx_status', timeout: 2000,
            rejectUnauthorized: false }, res => {
            let text = '';
            res.on('data', chunk => (text += chunk)).on('end', () => resolve(parseStubStatus(text)));
        });
        req.on('error', () => resolve(null)).on('timeout', () => req.destroy());
    });
}

// Extra report data from executables in /etc/aisystem/report.d/ (a CDN edge adds its
// link-expiry and blocked-encoding settings, for example). Each prints one JSON object
// within 5 s; its keys are added to the report (objects with the same key are merged).
async function reportHooks() {
    const names = (await fsp.readdir(REPORT_HOOKS).catch(() => [])).filter(n => !n.startsWith('.')).sort();
    const env = { ...process.env, PATH: `${path.dirname(process.execPath)}:${process.env.PATH || '/usr/bin:/bin'}` };
    const results = await Promise.all(names.map(async name => {
        const file = path.join(REPORT_HOOKS, name);
        try { fs.accessSync(file, fs.constants.X_OK); } catch { return null; }
        const out = await run(file, [], 5000, env);
        try {
            const value = JSON.parse(out.stdout);
            return value && typeof value === 'object' && !Array.isArray(value) ? { name, value } : { name, error: 'not a JSON object' };
        } catch {
            return { name, error: out.ok ? 'output is not JSON' : (out.stderr.trim().slice(-300) || 'failed') };
        }
    }));
    return results.filter(Boolean);
}

function mergeReport(report, hooks) {
    const errors = {};
    for (const hook of hooks) {
        if (hook.error) { errors[hook.name] = hook.error; continue; }
        for (const [key, value] of Object.entries(hook.value)) {
            const current = report[key];
            if (current && typeof current === 'object' && !Array.isArray(current) && value && typeof value === 'object' && !Array.isArray(value)) {
                report[key] = { ...current, ...value };
            } else if (current === undefined || current === null) {
                report[key] = value;
            }
        }
    }
    if (Object.keys(errors).length) report.hookErrors = errors;
    return report;
}

async function nginxConfigText() {
    if (!fs.existsSync('/etc/nginx/nginx.conf')) return null;
    const confD = (await fsp.readdir('/etc/nginx/conf.d').catch(() => [])).filter(n => n.endsWith('.conf'));
    const texts = await Promise.all(['/etc/nginx/nginx.conf', ...confD.map(n => path.join('/etc/nginx/conf.d', n))].map(readText));
    return texts.filter(Boolean).join('\n');
}

async function report() {
    const sampleSeconds = 1;
    const [stat1, net1, disk1] = await Promise.all(['/proc/stat', '/proc/net/dev', '/proc/diskstats'].map(readText));
    const started = Date.now();
    const slow = Promise.all([
        Promise.all(config.services.map(async name => [name, (await run('systemctl', ['is-active', name])).stdout.trim()])),
        run('systemctl', ['list-units', '--state=failed', '--plain', '--no-legend', '--no-pager']),
        pm2Apps(), nvmeHealth(), nginxConfigText(), readText('/proc/meminfo'), readText('/etc/os-release'),
        reportHooks(),
        run('git', ['-C', SELF_DIR, 'log', '-1', '--format=%h %cI %s']),
        serviceChecks(),
    ]);
    await new Promise(resolve => setTimeout(resolve, sampleSeconds * 1000));
    const [stat2, net2, disk2] = await Promise.all(['/proc/stat', '/proc/net/dev', '/proc/diskstats'].map(readText));
    const seconds = (Date.now() - started) / 1000;
    const [services, failed, pm2, nvme, nginxConf, meminfo, release, hooks, commit, checks] = await slow;
    const nginx = nginxConf === null ? null : await nginxStatus();

    const a = parseProcStat(stat1);
    const b = parseProcStat(stat2);
    const total = b.total - a.total || 1;
    const n1 = parseNetDev(net1);
    const n2 = parseNetDev(net2);
    const d1 = parseDiskStats(disk1);
    const d2 = parseDiskStats(disk2);
    const zones = nginxConf ? parseCacheZones(nginxConf) : [];
    // One entry per real mounted file system (and the ones holding an nginx cache).
    const findmnt = await run('findmnt', ['-rno', 'TARGET,FSTYPE', '-t', 'ext4,xfs,btrfs,zfs,ext3,f2fs,vfat']);
    const mountList = findmnt.stdout.split('\n').map(l => l.split(' ')[0]).filter(m => m && !m.startsWith('/boot/efi') && !m.startsWith('/snap'));
    const cacheMounts = await Promise.all(zones.map(async z => (await run('findmnt', ['-no', 'TARGET', '-T', z.path])).stdout.trim()));
    const filesystems = (await Promise.all([...new Set(['/', ...mountList, ...cacheMounts.filter(Boolean)])].map(filesystem))).filter(Boolean);

    return mergeReport({
        generatedAt: new Date().toISOString(),
        host: {
            hostname: os.hostname(), kernel: os.release(),
            os: /^PRETTY_NAME="?([^"\n]+)/m.exec(release || '')?.[1] || null,
            uptimeSeconds: Math.round(os.uptime()), bootedAt: new Date(Date.now() - os.uptime() * 1000).toISOString(),
        },
        cpu: {
            cores: os.cpus().length, loadAverage: os.loadavg().map(v => Math.round(v * 100) / 100),
            usedPercent: Math.round(1000 * (1 - (b.idle - a.idle) / total)) / 10,
            iowaitPercent: Math.round(1000 * (b.iowait - a.iowait) / total) / 10,
        },
        memory: parseMeminfo(meminfo || ''),
        network: Object.fromEntries(Object.entries(n2).map(([name, now]) => {
            const before = n1[name] || now;
            return [name, { ...now,
                rxBitsPerSecond: Math.round((now.rxBytes - before.rxBytes) * 8 / seconds),
                txBitsPerSecond: Math.round((now.txBytes - before.txBytes) * 8 / seconds) }];
        })),
        disks: Object.fromEntries(Object.entries(d2).map(([name, now]) => {
            const before = d1[name] || now;
            return [name, {
                readBytesPerSecond: Math.round((now.readBytes - before.readBytes) / seconds),
                writeBytesPerSecond: Math.round((now.writeBytes - before.writeBytes) / seconds),
                busyPercent: Math.min(100, Math.round((now.busyMs - before.busyMs) / seconds / 10)),
            }];
        })),
        filesystems, nvme,
        cache: zones.length ? { zones } : null,
        nginx,
        services: Object.fromEntries(services),
        checks,
        failedUnits: failed.stdout.split('\n').map(l => l.trim().split(/\s+/)[0]).filter(Boolean),
        pm2,
        aiSystem: {
            version: RUNNING_VERSION,
            commit: commit.ok ? commit.stdout.trim() : null,
            cli: Object.fromEntries(PROVIDERS.map(name => [name, findAgentCli(name)])),
            defaultCwd: config.defaultCwd,
            activeChats: [...runs.values()].map(r => ({ runId: r.runId, provider: r.provider, sessionId: r.sessionId, cwd: r.cwd, startedAt: r.startedAt })),
        },
    }, hooks);
}

// ---------------------------------------------------------------------------
// Chat

const runs = new Map();
const endedRuns = new Map(); // runId -> record of a chat that just ended, for a short while
const ENDED_RUN_KEEP_MS = 120 * 1000;
const RUN_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_ATTACH_MESSAGE = 100 * 1024;
// token-by-token events: on a very long run they are the first to be dropped from the buffer
const isDeltaLine = line => line.includes('"content_block_delta"') || line.startsWith('{"type":"message_update"');
// Pictures a CLI read (screenshots) come back in its events as base64, again in every later event that repeats the
// message: one Pi run with a few screenshots replayed as 35 MB. The apps never show them from the stream (the
// transcript has them), so the replay keeps the event and drops the picture.
const leanLine = line => (line.length > 65536 ? line.replace(/"data":"[A-Za-z0-9+/=]{4096,}"/g, '"data":""') : line);

// The lines of one chat run, and the responses streaming them (the one that started it, plus
// any GET /chat/attach). A listener that goes away never stops the run.
function createRunBuffer() {
    const lines = [], listeners = new Set();
    let bytes = 0, lean = false, ended = false;
    const send = (res, line) => { if (!res.writableEnded && !res.destroyed) res.write(`${line}\n`); };
    return {
        get ended() { return ended; },
        push(line) {
            if (ended) return;
            for (const res of listeners) send(res, line);
            if (lean && isDeltaLine(line)) return;
            line = leanLine(line);
            lines.push(line); bytes += line.length;
            if (bytes > RUN_BUFFER_BYTES && !lean) {
                lean = true;
                const kept = lines.filter(l => !isDeltaLine(l));
                lines.length = 0; lines.push(...kept);
                bytes = kept.reduce((n, l) => n + l.length, 0);
            }
        },
        // replays everything so far, then streams the rest (or ends at once if the run is over)
        listen(res) {
            for (const line of lines) send(res, line);
            if (ended) return void res.end();
            listeners.add(res);
            res.on('close', () => listeners.delete(res));
        },
        end() {
            ended = true;
            for (const res of listeners) if (!res.writableEnded) res.end();
            listeners.clear();
        },
    };
}

// GET /chat/attach?runId= or ?sessionId=: a chat run that is going on, replayed from its first line and then
// live. The first line is {"type":"edge_api_attach",...}. By runId (the dashboard's automations) a run that just
// ended is replayed too, for its answer. By sessionId (the chat apps) it is not: the apps then read the session's
// transcript, which has it all, instead of showing a finished run as working while its replay comes in.
function attachChat(res, runId, sessionId) {
    const match = r => r.buf && (runId ? r.runId === runId : r.sessionId === sessionId);
    const record = [...runs.values()].find(match) ?? (runId ? [...endedRuns.values()].reverse().find(match) : null); // a running one first
    if (!record) return sendJson(res, 404, { error: 'No running chat with that runId or sessionId.' });
    res.writeHead(200, {
        'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', 'X-Run-Id': record.runId,
    });
    res.write(JSON.stringify({ type: 'edge_api_attach', runId: record.runId, provider: record.provider, sessionId: record.sessionId,
        cwd: record.cwd, startedAt: record.startedAt, message: record.message, ended: record.buf.ended }) + '\n');
    record.buf.listen(res);
}

async function storeChatAttachment(req, res, name, directory = CHAT_ATTACHMENT_DIR) {
    if (Number(req.headers['content-length']) > MAX_CHAT_ATTACHMENT_BYTES) {
        req.resume();
        return sendJson(res, 413, { error: 'Chat attachments are limited to 20 MB per file.' });
    }
    await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
    const target = path.join(directory, name);
    const pending = path.join(directory, '.' + crypto.randomUUID());
    try {
        const file = await fsp.open(pending, 'wx', 0o600);
        let size = 0;
        try {
            for await (const chunk of req.iterator({ destroyOnReturn: false })) {
                size += chunk.length;
                if (size > MAX_CHAT_ATTACHMENT_BYTES) {
                    req.resume();
                    return sendJson(res, 413, { error: 'Chat attachments are limited to 20 MB per file.' });
                }
                await file.writeFile(chunk);
            }
        } finally { await file.close(); }
        if (!size) return sendJson(res, 400, { error: 'Empty attachments are not supported.' });
        await fsp.rename(pending, target);
        sendJson(res, 201, { path: target });
    } finally { await fsp.rm(pending, { force: true }); }
}

function claudeProjectDir(cwd) {
    return path.join(HOME, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
}

// The command line for one chat message. The message is written to stdin, never
// passed as an argument, so text starting with "-" cannot become an option.
const EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

// With approval "manual", every tool call that can change something waits for the operator: Claude Code
// and Codex run scripts/approval-hook.js before each tool (a PreToolUse hook), Pi loads
// scripts/approval-pi.js. Both ask this service over APPROVAL_SOCKET and wait for the answer.
const APPROVAL_HOOK = path.join(SELF_DIR, 'scripts', 'approval-hook.js');
const APPROVAL_PI = path.join(SELF_DIR, 'scripts', 'approval-pi.js');
const approvalHookCommand = () => `${JSON.stringify(process.execPath)} ${JSON.stringify(APPROVAL_HOOK)}`;

function chatCommand({ provider, sessionId, sessionFile, model, effort, partial }) {
    // The approval hook is always installed: whether a tool call waits is decided per call from the run's
    // current mode (POST /v1/chat/mode changes it for runs already going), so Auto and Manual both work mid-run.
    if (provider === 'pi') {
        // JSON events on stdout; the piped message is the prompt. Pi asks before resuming a
        // session from another folder, so a session is opened by its file, in its own folder.
        const args = ['--mode', 'json', '--model', model || config.piModel || PI_DEFAULT_MODEL];
        if (effort) args.push('--thinking', effort === 'ultra' ? 'max' : effort);
        if (sessionId) args.push('--session', sessionFile || sessionId);
        args.push('--extension', APPROVAL_PI);
        return { bin: findAgentCli('pi'), args };
    }
    if (provider === 'claude') {
        const args = ['-p', '--output-format', 'stream-json', '--verbose',
            '--permission-mode', 'acceptEdits', '--allowedTools', ...CLAUDE_TOOLS];
        {
            args.push('--settings', JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*',
                hooks: [{ type: 'command', command: approvalHookCommand(), timeout: MAX_RUN_SECONDS }] }] } }));
        }
        if (partial) args.push('--include-partial-messages');
        if (sessionId) args.push('--resume', sessionId);
        if (model) args.push('--model', model);
        if (effort) args.push('--effort', effort);
        return { bin: findAgentCli('claude'), args };
    }
    const args = ['exec'];
    if (sessionId) args.push('resume');
    args.push('--json', '--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check');
    { // a hook given on the command line is not "trusted" by Codex until this flag says so
        args.push('--dangerously-bypass-hook-trust', '-c',
            `hooks.PreToolUse=[{matcher="*",hooks=[{type="command",command='${approvalHookCommand()}',timeout=${MAX_RUN_SECONDS}}]}]`);
    }
    if (model) args.push('-m', model);
    if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
    if (sessionId) args.push(sessionId);
    args.push('-');
    return { bin: findAgentCli('codex'), args };
}

function deepseekScreenshots(entries) {
    if (!Array.isArray(entries)) return [];
    return entries.slice(0, 8).filter(entry =>
        typeof entry?.name === 'string' && /\.(png|jpe?g|gif|webp)$/i.test(entry.name) &&
        typeof entry.path === 'string' && path.dirname(entry.path) === CHAT_ATTACHMENT_DIR &&
        /^[0-9a-f-]{36}\.(png|jpe?g|gif|webp)$/i.test(path.basename(entry.path)));
}

const deepseekTranscript = id => path.join(DEEPSEEK_TRANSCRIPTS, `${id}.jsonl`);
async function openDeepSeekTranscript(id, { cwd, model, effort, message }) {
    const file = deepseekTranscript(id);
    if (!(await fsp.stat(file).catch(() => null))) {
        await fsp.writeFile(file, JSON.stringify({ type: 'session', id, cwd, title: cleanTitle(message.split('\n\n<runmyservers-chat-attachments>')[0]) }) + '\n', { mode: 0o600, flag: 'wx' });
    }
    await appendDeepSeek(id, { type: 'selection', model, effort });
    await appendDeepSeek(id, { role: 'user', type: 'text', text: message });
}

function appendDeepSeek(id, message) {
    return fsp.appendFile(deepseekTranscript(id), JSON.stringify({ at: new Date().toISOString(), ...message }) + '\n');
}

async function saveDeepSeekEvent(id, event) {
    if (event.type === 'message_end') {
        for (const block of event.message.content) {
            if (block.type === 'text' && block.text) await appendDeepSeek(id, { role: 'assistant', type: 'text', text: block.text });
            if (block.type === 'toolCall') await appendDeepSeek(id, { role: 'assistant', type: 'tool_use', id: block.id, name: block.name, input: block.arguments });
        }
    } else if (event.type === 'tool_execution_end') {
        await appendDeepSeek(id, { role: 'tool', type: 'tool_result', id: event.toolCallId, isError: event.isError, output: textOf(event.result.content).slice(0, 20000) });
    } else if (event.type === 'edge_api_progress' || event.type === 'edge_api_question') {
        await appendDeepSeek(id, { type: event.type === 'edge_api_progress' ? 'progress' : 'question', event });
    } else if (event.type === 'error') {
        await appendDeepSeek(id, { role: 'assistant', type: 'error', text: event.message });
    }
}

async function findDeepSeekSession(id) {
    const file = deepseekTranscript(id);
    const stat = await fsp.stat(file).catch(() => null);
    if (!stat) return null;
    const info = await cachedSessionInfo(file, stat, entries => {
        const info = {};
        for (const entry of entries) {
            if (entry.type === 'session') Object.assign(info, { id: entry.id, cwd: entry.cwd, title: entry.title });
            if (entry.type === 'selection') Object.assign(info, { model: entry.model, effort: entry.effort });
        }
        return info;
    });
    return { ...info, updatedAt: stat.mtime.toISOString(), sizeBytes: stat.size };
}

async function listDeepSeekSessions(cwd) {
    const files = await fsp.readdir(DEEPSEEK_TRANSCRIPTS).catch(() => []);
    const sessions = await Promise.all(files.filter(file => file.endsWith('.jsonl') && UUID_RE.test(file.slice(0, -6)))
        .map(file => findDeepSeekSession(file.slice(0, -6))));
    return sessions.filter(session => session?.id && (!cwd || session.cwd === cwd)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

async function readDeepSeekMessages(id, limit) {
    const file = deepseekTranscript(id);
    if (!await fsp.stat(file).catch(() => null)) return null;
    const messages = [];
    for await (const entry of jsonLines(file)) {
        if (entry.type === 'session' || entry.type === 'selection') continue;
        if (entry.type === 'question' && entry.event.state !== 'pending') {
            const pending = messages.find(message => message.type === 'question' && message.event.id === entry.event.id);
            if (pending) Object.assign(pending.event, entry.event);
            continue;
        }
        messages.push(entry);
        if (messages.length > limit) messages.shift();
    }
    const running = [...runs.values()].find(record => record.sessionId === id);
    for (const message of messages) {
        if (message.type === 'question' && message.event.state === 'pending' && !running?.questions?.has(message.event.id)) {
            message.event.state = 'cancelled';
        }
    }
    return messages;
}

function finishDeepSeekQuestion(record, id, result, state) {
    const pending = record.questions.get(id);
    if (!pending) return false;
    record.questions.delete(id);
    clearTimeout(pending.timer);
    if (record.child.connected) record.child.send({ type: 'question-answer', id, result }, () => {});
    const event = { type: 'edge_api_question', runId: record.runId, id, state };
    record.saveDeepSeek?.(event);
    record.buf.push(JSON.stringify(event));
    return true;
}

function receiveDeepSeekQuestion(record, event) {
    if (event.type === 'question-cancelled') return finishDeepSeekQuestion(record, event.id, { cancelled: true }, 'cancelled');
    if (event.type !== 'question' || typeof event.id !== 'string' || !Array.isArray(event.questions) || record.questions.has(event.id)) return;
    const timer = setTimeout(() => finishDeepSeekQuestion(record, event.id, { cancelled: true }, 'expired'), APPROVAL_WAIT_MS);
    timer.unref();
    record.questions.set(event.id, { questions: event.questions, timer });
    const question = { type: 'edge_api_question', runId: record.runId, id: event.id, state: 'pending', questions: event.questions };
    record.saveDeepSeek?.(question);
    record.buf.push(JSON.stringify(question));
}

async function answerDeepSeekQuestion(req, res) {
    const body = await readBody(req);
    const record = runs.get(body.runId);
    const pending = record?.questions?.get(body.id);
    if (!pending) return sendJson(res, 404, { error: 'This question is no longer waiting for an answer.' });
    if (body.cancelled === true) {
        finishDeepSeekQuestion(record, body.id, { cancelled: true }, 'cancelled');
        return sendJson(res, 200, { state: 'cancelled' });
    }
    const answers = body.answers;
    if (!Array.isArray(answers) || answers.length !== pending.questions.length) {
        return sendJson(res, 400, { error: 'Answer every question.' });
    }
    const result = [];
    for (const q of pending.questions) {
        const item = answers.find(answer => answer?.id === q.id);
        const selected = item?.selected;
        const custom = typeof item?.custom === 'string' ? item.custom.trim() : '';
        const fixed = q.intent?.kind === 'plan-review' || q.intent?.kind === 'approval';
        if (!Array.isArray(selected) || new Set(selected).size !== selected.length || selected.some(value => !q.options?.some(option => option.label === value)) ||
            (!q.multiSelect && selected.length + Number(!!custom) !== 1) || (!selected.length && !custom) || custom.length > 4000 || (fixed && custom)) {
            return sendJson(res, 400, { error: 'Choose a valid answer for each question.' });
        }
        result.push({ id: q.id, selected, ...(custom && { custom }) });
    }
    finishDeepSeekQuestion(record, body.id, { answers: result }, 'answered');
    return sendJson(res, 200, { state: 'answered' });
}

function validateChat(body) {
    const provider = body.provider || 'claude';
    if (!PROVIDERS.includes(provider)) return `provider must be one of ${PROVIDERS.join(', ')}.`;
    if (typeof body.message !== 'string' || !body.message.trim()) return 'message is required.';
    if (body.sessionId !== undefined && !(typeof body.sessionId === 'string' && UUID_RE.test(body.sessionId))) {
        return 'sessionId must be a session UUID.';
    }
    if (body.model !== undefined && !(typeof body.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/\-[\]]{0,119}$/.test(body.model))) {
        return 'model is not a valid model name.';
    }
    if (provider === 'deepseek' && body.model && !Object.hasOwn(DEEPSEEK_MODELS, body.model)) return 'Choose DeepSeek Flash or DeepSeek Pro.';
    if (body.effort !== undefined && !EFFORTS.includes(body.effort)) return `effort must be one of ${EFFORTS.join(', ')}.`;
    if (body.approval !== undefined && !['manual', 'auto'].includes(body.approval)) return 'approval must be "manual" or "auto".';
    if (body.cwd !== undefined && !(typeof body.cwd === 'string' && path.isAbsolute(body.cwd))) {
        return 'cwd must be an absolute path.';
    }
    return null;
}

function sessionIdFromEvent(provider, event) {
    if (provider === 'pi' || provider === 'deepseek') return event.type === 'session' && typeof event.id === 'string' && UUID_RE.test(event.id) ? event.id : null;
    if (provider === 'claude') return typeof event.session_id === 'string' ? event.session_id : null;
    for (const key of ['thread_id', 'session_id', 'conversation_id']) {
        if (typeof event[key] === 'string' && UUID_RE.test(event[key])) return event[key];
    }
    return null;
}

const startingDeepSeekSessions = new Set();
async function chat(req, res) {
    const body = await readBody(req);
    const existing = body.provider === 'deepseek' && body.sessionId;
    if (!existing) return runChat(req, res, body);
    if (startingDeepSeekSessions.has(existing)) return sendJson(res, 409, { error: 'This DeepSeek session is already starting a message.' });
    startingDeepSeekSessions.add(existing);
    try { return await runChat(req, res, body); }
    finally { startingDeepSeekSessions.delete(existing); }
}

async function runChat(req, res, body) {
    const problem = validateChat(body);
    if (problem) return sendJson(res, 400, { error: problem });
    const provider = body.provider || 'claude';
    // "/login" alone starts the CLI's login; a Claude login waiting for its code takes the next message.
    if (body.message.trim() === '/login') return startLogin(provider, res);
    const pending = logins.get(provider);
    if (pending?.waitingForCode && isLoginCode(body.message)) return sendLoginCode(pending, body.message, res);
    // A Claude session can only be resumed from the folder it was started in.
    let cwd = body.cwd || config.defaultCwd;
    let sessionFile = null, deepseekSession;
    if (body.sessionId && provider === 'deepseek') {
        deepseekSession = await findDeepSeekSession(body.sessionId);
        if (!deepseekSession) return sendJson(res, 404, { error: 'No DeepSeek Harness session with that id on this server.' });
        cwd = deepseekSession.cwd;
    } else if (body.sessionId && provider === 'pi') {
        const session = await findPiSession(body.sessionId);
        if (!session) return sendJson(res, 404, { error: 'No Pi session with that id on this server.' });
        sessionFile = session.file;
        if (session.cwd) cwd = session.cwd;
    } else if (body.sessionId && provider === 'claude') {
        const session = await findClaudeSession(body.sessionId);
        if (!session) return sendJson(res, 404, { error: 'No Claude session with that id on this server.' });
        if (session.cwd) cwd = session.cwd;
    } else if (body.sessionId && !body.cwd) {
        cwd = (await listCodexSessions(null)).find(s => s.id === body.sessionId)?.cwd || cwd;
    }
    const stat = await fsp.stat(cwd).catch(() => null);
    if (!stat?.isDirectory()) return sendJson(res, 400, { error: `cwd ${cwd} is not a directory.` });
    if (body.sessionId && [...runs.values()].some(r => r.sessionId === body.sessionId)) {
        return sendJson(res, 409, { error: 'This session is already answering a message. Stop it or wait.' });
    }
    const isDeepSeek = provider === 'deepseek';
    const deepseekId = isDeepSeek ? body.sessionId || crypto.randomUUID() : null;
    const deepseekModel = body.model || deepseekSession?.model || 'deepseek-flash';
    const requestedEffort = body.effort || deepseekSession?.effort;
    const deepseekEffort = requestedEffort === 'off' ? 'off' : ['max', 'xhigh', 'ultra'].includes(requestedEffort) ? 'max' : requestedEffort ? 'high' : '';
    const command = () => isDeepSeek
        ? { bin: findAgentCli('deepseek'), args: [path.join(SELF_DIR, 'scripts', 'deepseek-chat.mjs'), DEEPSEEK_INSTALL,
            DEEPSEEK_HOME, deepseekId, deepseekModel, deepseekEffort, body.sessionId ? 'resume' : 'new', body.interactive ? 'interactive' : 'batch'] }
        : chatCommand({ ...body, provider, sessionFile });
    let { bin, args } = command();
    // Pi's API keys come with each request from the homepage (X-Pi-Api-Keys: {"deepseek": "sk-..."}) and are
    // used for this run only, never stored here.
    const headerKeys = provider === 'pi' || isDeepSeek ? piKeysFromHeader(req.headers['x-pi-api-keys']) : {};
    const deepseekKey = isDeepSeek && (headerKeys.DEEPSEEK_API_KEY || piKeyEnv().DEEPSEEK_API_KEY);
    if (isDeepSeek && !deepseekKey) return sendJson(res, 400, { error: 'Add a DeepSeek API key in Settings → My CLIs.' });
    const screenshots = isDeepSeek ? deepseekScreenshots(body.deepseekScreenshots) : [];
    if (screenshots.length && deepseekModel !== 'deepseek-flash') return sendJson(res, 400, { error: 'Choose DeepSeek Flash to send screenshots.' });
    const runId = crypto.randomUUID();
    const startedAt = new Date().toISOString();
    res.writeHead(200, {
        'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', 'X-Run-Id': runId,
    });
    // Every line of the run is kept, so a page that reloads (or a homepage that restarts) can re-attach with
    // GET /chat/attach and watch it live again. The run continues when nobody listens; its session file keeps the result.
    const buf = createRunBuffer();
    buf.listen(res);
    const write = line => buf.push(line);
    const approval = body.approval === 'manual' ? 'manual' : 'auto';
    // "approval" tells the dashboard this agent knows approvals: an older one leaves it out
    write(JSON.stringify({ type: 'edge_api_run', runId, provider, cwd, hostname: os.hostname(), startedAt, approval }));

    // A missing CLI is installed right here (Claude Code and Codex together; Pi on its own), and the chat goes on.
    if (!bin) {
        await installMissingClis(runId, event => write(JSON.stringify(event)), ['pi', 'deepseek'].includes(provider) ? [provider] : ['claude', 'codex']);
        ({ bin, args } = command());
        const status = bin ? (await authStatus())[provider] : null;
        if (!bin || !(status.loggedIn || Object.keys(headerKeys).length)) {
            write(JSON.stringify({ type: 'edge_api_install', state: bin ? 'needs_login' : 'failed', provider,
                text: bin ? `${CLI_NAMES[provider]} is installed but not logged in on this server. `
                    + (provider === 'pi' ? 'Add the DeepSeek key on the homepage (Settings → Light AI), then send your message again.'
                        : 'Send /login (or store the shared Claude token from the homepage), then send your message again.')
                    : `${provider} could not be installed; see the lines above.` }));
            write(JSON.stringify({ type: 'edge_api_exit', runId, sessionId: null, code: null, install: bin ? 'needs_login' : 'failed' }));
            buf.end();
            return maybeRestart();
        }
    }

    // Credentials sent by the homepage are used for this process only and never stored.
    const env = cliEnv(bin);
    const anthropicKey = req.headers['x-anthropic-api-key'];
    const openaiKey = req.headers['x-openai-api-key'];
    if (provider === 'claude' && anthropicKey) env.ANTHROPIC_API_KEY = String(anthropicKey);
    if (provider === 'codex' && openaiKey) Object.assign(env, { OPENAI_API_KEY: String(openaiKey), CODEX_API_KEY: String(openaiKey) });
    if (provider === 'pi') Object.assign(env, piKeyEnv(), headerKeys);
    // the hook finds its chat by this token; without it every tool call is refused
    const approvalToken = crypto.randomBytes(32).toString('hex');
    delete env.AISYSTEM_APPROVAL;
    Object.assign(env, { AISYSTEM_APPROVAL: approvalToken, AISYSTEM_APPROVAL_SOCKET: APPROVAL_SOCKET });

    if (isDeepSeek) Object.assign(env, { DEEPSEEK_API_KEY: deepseekKey, AISYSTEM_DEEPSEEK_CWD: cwd });
    if (isDeepSeek) await fsp.mkdir(DEEPSEEK_TRANSCRIPTS, { recursive: true, mode: 0o700 });
    const child = spawn(isDeepSeek ? process.execPath : bin, args, { cwd, env, stdio: isDeepSeek ? ['pipe', 'pipe', 'pipe', 'ipc'] : ['pipe', 'pipe', 'pipe'] });
    child.stdin.on('error', () => {});
    child.stdin.end(isDeepSeek ? JSON.stringify({ message: body.message, screenshots }) : body.message);
    const record = { runId, provider, cwd, sessionId: body.sessionId || null, startedAt, child, buf,
        message: String(body.message).slice(0, MAX_ATTACH_MESSAGE), approval, approvals: new Map(), questions: new Map() };
    if (isDeepSeek) {
        record.saveDeepSeek = event => {
            if (!transcript) return;
            transcript = transcript.then(() => saveDeepSeekEvent(deepseekId, event));
            transcript.catch(() => {});
        };
        child.on('message', event => receiveDeepSeekQuestion(record, event));
    }
    runs.set(runId, record);
    approvalRuns.set(approvalToken, record);
    const timer = setTimeout(() => child.kill('SIGTERM'), MAX_RUN_SECONDS * 1000);

    let stderr = '';
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    let transcript;
    if (isDeepSeek && body.sessionId) {
        transcript = openDeepSeekTranscript(deepseekId, { cwd, model: deepseekModel, effort: deepseekEffort, message: body.message });
    }
    readline.createInterface({ input: child.stdout }).on('line', line => {
        if (isDeepSeek) {
            let event;
            try {
                event = JSON.parse(line);
                if (event.type === 'edge_api_progress') {
                    event.runId = runId;
                    line = JSON.stringify(event);
                }
                if (event.type === 'session' && !transcript) {
                    transcript = openDeepSeekTranscript(deepseekId, { cwd, model: deepseekModel, effort: deepseekEffort, message: body.message });
                }
                record.saveDeepSeek(event);
            } catch {}
        }
        if (!record.sessionId) {
            try { record.sessionId = sessionIdFromEvent(provider, JSON.parse(line)); } catch {}
        }
        write(line);
    });
    child.on('error', error => { stderr += `\n${error.message}`; });
    child.on('close', async (code, signal) => {
        clearTimeout(timer);
        for (const id of record.questions.keys()) finishDeepSeekQuestion(record, id, { cancelled: true }, 'cancelled');
        if (transcript) await transcript.catch(error => write(JSON.stringify({ type: 'error', message: `Could not save chat: ${error.message}` })));
        runs.delete(runId);
        approvalRuns.delete(approvalToken);
        for (const id of [...record.approvals.keys()]) decideApproval(record, id, 'cancelled');
        write(JSON.stringify({ type: 'edge_api_exit', runId, sessionId: record.sessionId, code, signal,
            stderr: code === 0 ? undefined : stderr.trim() || undefined }));
        buf.end();
        endedRuns.set(runId, record); // a client re-attaching right at the end still gets the exit
        setTimeout(() => endedRuns.delete(runId), ENDED_RUN_KEEP_MS).unref();
        maybeRestart();
    });
}

// ---------------------------------------------------------------------------
// Approvals
//
// A chat started with approval "manual" asks before each tool call that can change something (commands,
// file writes and edits, web fetches, MCP tools). The hook connects to APPROVAL_SOCKET (root only) and sends
// one line {token, tool, input, cwd}; the chat's stream then gets
//   {"type":"edge_api_approval","state":"pending","id","runId","tool","title","command","detail"?,"why"?,"cwd","at"}
// with the exact command or file change. POST /chat/approve answers it, and the stream gets
//   {"type":"edge_api_approval","state":"approved"|"denied"|"expired"|"cancelled","id","runId","at"}.
// The hook gets {"allow": true} or {"allow": false, "reason"}. Anything unclear is refused.

const approvalRuns = new Map(); // approval token -> chat record
const READ_ONLY_TOOLS = new Set([
    'Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'TodoWrite', 'TodoRead', 'WebSearch', 'Task', 'Agent', 'TaskOutput',
    'BashOutput', 'ToolSearch', 'Skill', 'ExitPlanMode', 'EnterPlanMode', // Claude Code (a subagent's own tools are asked for too)
    'read', 'grep', 'find', 'ls', // Pi
]);
const DEEPSEEK_SESSION_TOOLS = new Set(['todo_write', 'ask_user_question', 'enter_plan_mode', 'exit_plan_mode', 'get_goal', 'create_goal', 'update_goal']);
const APPROVAL_TEXT_MAX = 20000;
const clipApprovalText = text => text.length > APPROVAL_TEXT_MAX
    ? `${text.slice(0, APPROVAL_TEXT_MAX)}\n… (${text.length - APPROVAL_TEXT_MAX} more characters)` : text;
const asText = value => (typeof value === 'string' ? value : JSON.stringify(value ?? null, null, 2));
const diffText = (before, after) => [...asText(before ?? '').split('\n').map(l => `- ${l}`),
    ...asText(after ?? '').split('\n').map(l => `+ ${l}`)].join('\n');

// What the operator is asked to approve, or null for a tool that only reads.
function describeToolCall(tool, input) {
    tool = String(tool || '');
    input = input && typeof input === 'object' ? input : {};
    if (READ_ONLY_TOOLS.has(tool)) return null;
    let call;
    if (/^(bash|shell|exec_command|local_shell)$/i.test(tool)) {
        const command = Array.isArray(input.command) ? input.command.join(' ') : asText(input.command ?? input.cmd ?? '');
        call = { title: 'Run a command', command, why: typeof input.description === 'string' ? input.description : undefined };
    } else if (/^write$/i.test(tool)) {
        call = { title: 'Write a file', command: asText(input.file_path ?? input.path ?? ''), detail: asText(input.content ?? '') };
    } else if (/^edit$/i.test(tool) && Array.isArray(input.edits)) { // Pi
        call = { title: 'Edit a file', command: asText(input.path ?? input.file_path ?? ''),
            detail: input.edits.map(e => diffText(e.oldText ?? e.old_string, e.newText ?? e.new_string)).join('\n\n') };
    } else if (/^edit$/i.test(tool)) {
        call = { title: 'Edit a file', command: asText(input.file_path ?? input.path ?? ''),
            detail: diffText(input.old_string ?? input.oldText, input.new_string ?? input.newText) + (input.replace_all ? '\n(every occurrence)' : '') };
    } else if (tool === 'MultiEdit') {
        call = { title: 'Edit a file', command: asText(input.file_path ?? ''),
            detail: (Array.isArray(input.edits) ? input.edits : []).map(e => diffText(e.old_string, e.new_string)).join('\n\n') };
    } else if (tool === 'NotebookEdit') {
        call = { title: 'Edit a notebook', command: asText(input.notebook_path ?? ''), detail: asText(input.new_source ?? '') };
    } else if (tool === 'WebFetch') {
        call = { title: 'Fetch a web page', command: asText(input.url ?? ''), detail: input.prompt ? asText(input.prompt) : undefined };
    } else if (/^apply_patch$/i.test(tool)) {
        call = { title: 'Change files', command: asText(input.command ?? input.patch ?? input.input ?? input) };
    } else {
        call = { title: `Use ${tool}`, command: asText(input) };
    }
    return { tool, title: call.title, command: clipApprovalText(call.command),
        ...(call.detail && { detail: clipApprovalText(call.detail) }), ...(call.why && { why: call.why.slice(0, 500) }) };
}

const APPROVAL_REASONS = {
    denied: 'The operator denied this in RunMyServers, so it did not run. Do not try to do the same another way: '
        + 'explain what you wanted to do and ask the operator how to go on.',
    expired: 'Nobody approved this within an hour, so it did not run.',
    cancelled: 'The chat was stopped before this was approved, so it did not run.',
};

function answerHook(socket, allow, reason) {
    if (!socket.destroyed) socket.end(JSON.stringify(allow ? { allow: true } : { allow: false, reason }) + '\n');
}

// Settles one waiting approval; false when it is not waiting (anymore).
function decideApproval(record, id, state, note) {
    const waiting = record.approvals.get(id);
    if (!waiting) return false;
    record.approvals.delete(id);
    clearTimeout(waiting.timer);
    const reason = state === 'denied' && note ? `${APPROVAL_REASONS.denied} The operator said: ${note}` : APPROVAL_REASONS[state];
    answerHook(waiting.socket, state === 'approved', reason);
    record.buf.push(JSON.stringify({ type: 'edge_api_approval', state, id, runId: record.runId, at: new Date().toISOString(),
        ...(state === 'denied' && note && { note }) }));
    return true;
}

function requestApproval(request, socket) {
    const record = typeof request?.token === 'string' ? approvalRuns.get(request.token) : null;
    if (!record || record.buf.ended) {
        return answerHook(socket, false, 'This tool call is not part of a chat started from RunMyServers, so it cannot be approved.');
    }
    if (record.provider === 'deepseek' && DEEPSEEK_SESSION_TOOLS.has(request.tool)) return answerHook(socket, true);
    const call = describeToolCall(request.tool, request.input);
    if (!call || record.approval === 'auto') return answerHook(socket, true); // Auto: nothing to ask

    const id = crypto.randomUUID();
    const timer = setTimeout(() => decideApproval(record, id, 'expired'), APPROVAL_WAIT_MS);
    timer.unref();
    record.approvals.set(id, { socket, timer });
    socket.on('close', () => decideApproval(record, id, 'cancelled')); // the CLI went away (stopped, killed)
    record.buf.push(JSON.stringify({ type: 'edge_api_approval', state: 'pending', id, runId: record.runId, ...call,
        cwd: typeof request.cwd === 'string' ? request.cwd : record.cwd, at: new Date().toISOString() }));
}

function startApprovalServer() {
    fs.rmSync(APPROVAL_SOCKET, { force: true });
    const server = net.createServer(socket => {
        let text = '';
        socket.setEncoding('utf8');
        socket.on('error', () => {});
        const onData = chunk => {
            text += chunk;
            const end = text.indexOf('\n');
            if (end < 0) { if (text.length > 4 * 1024 * 1024) socket.destroy(); return; }
            socket.off('data', onData);
            let request = null;
            try { request = JSON.parse(text.slice(0, end)); } catch {}
            requestApproval(request, socket);
        };
        socket.on('data', onData);
    });
    const oldMask = process.umask(0o077); // root only, from the moment the socket exists
    server.listen(APPROVAL_SOCKET, () => {
        process.umask(oldMask);
        fs.chmodSync(APPROVAL_SOCKET, 0o600);
    });
    server.on('error', error => { process.umask(oldMask); console.error(`Approval socket: ${error.message}`); });
    return server;
}

// POST /chat/mode {mode: "manual"|"auto"}: the mode of every chat running on this server now. Going to Auto
// approves the calls already waiting (the operator asked for no more questions); Manual asks from the next call on.
async function setApprovalMode(req, res) {
    const body = await readBody(req);
    if (!['manual', 'auto'].includes(body.mode)) return sendJson(res, 400, { error: 'mode must be "manual" or "auto".' });
    let runsChanged = 0, approved = 0;
    for (const record of approvalRuns.values()) {
        if (record.buf.ended) continue;
        runsChanged++;
        record.approval = body.mode;
        if (body.mode === 'auto') for (const id of [...record.approvals.keys()]) if (decideApproval(record, id, 'approved')) approved++;
    }
    sendJson(res, 200, { mode: body.mode, runs: runsChanged, approved });
}

// POST /chat/approve {runId, id, decision: "approve"|"deny", reason?}
async function approve(req, res) {
    const body = await readBody(req);
    if (typeof body.id !== 'string' || !UUID_RE.test(body.id) || !['approve', 'deny'].includes(body.decision)) {
        return sendJson(res, 400, { error: 'Send the approval id and a decision: approve or deny.' });
    }
    const record = [...runs.values()].find(r => (body.runId ? r.runId === body.runId : true) && r.approvals?.has(body.id));
    const note = typeof body.reason === 'string' ? body.reason.trim().slice(0, 1000) : '';
    const state = body.decision === 'approve' ? 'approved' : 'denied';
    if (!record || !decideApproval(record, body.id, state, note)) {
        return sendJson(res, 404, { error: 'This is no longer waiting for an answer: it was answered already, it expired, or the chat ended.' });
    }
    sendJson(res, 200, { state });
}

// Installs whichever of Claude Code / Codex is missing with scripts/install-clis.sh and
// reports each step as {"type":"edge_api_install","state","text",...}. Resolves to the
// list of CLIs that are installed afterwards.
function installMissingClis(runId, emit, wanted = ['claude', 'codex']) {
    const missing = wanted.filter(name => !findAgentCli(name));
    if (!missing.length) return Promise.resolve(wanted);
    const names = missing.map(n => CLI_NAMES[n]).join(' and ');
    emit({ type: 'edge_api_install', state: 'started', missing, text: `${names} not installed on ${os.hostname()}; installing now (about a minute)…` });
    return new Promise(resolve => {
        const child = spawn('bash', [path.join(SELF_DIR, 'scripts', 'install-clis.sh'), ...missing],
            { cwd: '/', env: { ...process.env, HOME }, stdio: ['ignore', 'pipe', 'pipe'] });
        runs.set(runId, { runId, provider: 'install', cwd: '/', sessionId: null, startedAt: new Date().toISOString(), child, install: true });
        const timer = setTimeout(() => child.kill('SIGTERM'), 15 * 60 * 1000);
        const onLine = line => { if (line.trim()) emit({ type: 'edge_api_install', state: 'output', text: stripAnsi(line) }); };
        readline.createInterface({ input: child.stdout }).on('line', onLine);
        readline.createInterface({ input: child.stderr }).on('line', onLine);
        child.on('error', error => onLine(error.message));
        child.on('close', code => {
            clearTimeout(timer);
            runs.delete(runId);
            agentCliCache.clear();
            const installed = PROVIDERS.filter(name => findAgentCli(name));
            const ok = missing.every(name => installed.includes(name));
            emit({ type: 'edge_api_install', state: ok ? 'succeeded' : 'failed', installed, code,
                text: ok ? `Installed ${names}.` : `Installation did not finish (exit ${code}).` });
            resolve(installed);
        });
    });
}

// Every Claude Code and Codex process on the edge: the ones this API started and the
// ones started elsewhere (a terminal over SSH, a script). Child processes of a CLI are
// left out; stopping the top one stops them.
function parsePs(text) {
    const rows = [];
    for (const line of text.split('\n')) {
        const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
        if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), elapsedSeconds: Number(m[3]), tty: m[4], comm: m[5], args: m[6] });
    }
    const command = r => r.args.replace(/^\S*node\s+/, '').split(' ')[0];
    const isCli = r => ['claude', 'codex', 'pi'].includes(r.comm) || /(^|\/)(claude|codex|pi)$/.test(command(r));
    const clis = rows.filter(isCli);
    const pids = new Set(clis.map(r => r.pid));
    return clis.filter(r => !pids.has(r.ppid)).map(r => ({
        ...r,
        provider: r.comm === 'pi' || /(^|\/)pi$/.test(command(r)) ? 'pi'
            : /codex/.test(r.comm) || /(^|\/)codex(\s|$)/.test(r.args) ? 'codex' : 'claude',
    }));
}

async function cliProcesses() {
    const ps = await run('ps', ['-eo', 'pid=,ppid=,etimes=,tty=,comm=,args=', '--cols', '4000']);
    const list = [...runs.values()].filter(r => r.provider === 'deepseek' && r.child.pid).map(r => ({
        pid: r.child.pid, provider: r.provider, source: 'api', runId: r.runId, sessionId: r.sessionId,
        status: 'running', cwd: r.cwd, startedAt: r.startedAt,
    }));
    for (const p of parsePs(ps.stdout)) {
        const record = [...runs.values()].find(r => r.child.pid === p.pid);
        const resumeArg = /(?:--resume|resume|--session)\s+(?:\S*_)?([0-9a-f]{8}-[0-9a-f-]{27})/i.exec(p.args)?.[1] || null;
        // Claude Code keeps a small status file per process.
        const meta = p.provider === 'claude'
            ? JSON.parse(await readText(path.join(HOME, '.claude', 'sessions', `${p.pid}.json`)) || 'null')
            : null;
        const cwd = await fsp.readlink(`/proc/${p.pid}/cwd`).catch(() => null);
        list.push({
            pid: p.pid,
            provider: p.provider,
            source: record ? 'api' : p.tty !== '?' ? 'terminal' : 'other',
            runId: record?.runId || null,
            sessionId: record?.sessionId || meta?.sessionId || resumeArg,
            status: meta?.status || (record ? 'running' : null),
            tty: p.tty === '?' ? null : p.tty,
            cwd,
            startedAt: new Date(Date.now() - p.elapsedSeconds * 1000).toISOString(),
            elapsedSeconds: p.elapsedSeconds,
            command: p.args.slice(0, 300),
        });
    }
    return list;
}

// Every process below `pid` (children, their children...), from one ps listing.
function descendants(psText, pid) {
    const kids = new Map();
    for (const line of psText.split('\n')) {
        const [child, parent] = line.trim().split(/\s+/).map(Number);
        if (child && parent) { if (!kids.has(parent)) kids.set(parent, []); kids.get(parent).push(child); }
    }
    const out = [], todo = [pid];
    while (todo.length) for (const child of kids.get(todo.pop()) ?? []) { out.push(child); todo.push(child); }
    return out;
}

// When a process started (/proc/<pid>/stat field 22): tells a pid that was reused apart from the one we meant.
async function processStart(pid) {
    const stat = await readText(`/proc/${pid}/stat`);
    return stat ? stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || null : null;
}

// Stops a CLI and the commands it is running. Pi starts each shell command in a session of its own, so the
// command is not in Pi's process group and kept going after Pi was stopped (a build, a restart, a script).
// The CLI gets `signal` first (SIGINT lets it save its session); whatever is still running of the CLI and the
// processes it had at that moment gets SIGTERM after 3 s and SIGKILL after 6 s.
async function stopProcess(pid, signal) {
    const ps = await run('ps', ['-eo', 'pid=,ppid=']);
    const procs = await Promise.all([pid, ...descendants(ps.stdout, pid)].map(async p => ({ pid: p, start: await processStart(p) })));
    if (!procs[0].start) return false;
    try { process.kill(pid, signal); } catch { return false; }
    const sweep = async sig => {
        for (const p of procs) if (p.start && await processStart(p.pid) === p.start) try { process.kill(p.pid, sig); } catch {}
    };
    setTimeout(() => sweep('SIGTERM'), 3000).unref();
    setTimeout(() => sweep('SIGKILL'), 6000).unref();
    return true;
}

async function stop(req, res) {
    const body = await readBody(req);
    const matches = r => (body.runId && r.runId === body.runId) || (body.sessionId && r.sessionId === body.sessionId);
    const record = [...runs.values()].find(matches);
    if (record && await stopProcess(record.child.pid, 'SIGINT')) {
        return sendJson(res, 202, { stopping: record.runId, pid: record.child.pid });
    }
    // Any other Claude or Codex process, by pid or by the session it has open. Only
    // processes in the /processes list can be stopped this way.
    const processes = await cliProcesses();
    const targets = processes.filter(p => (body.pid && p.pid === Number(body.pid)) ||
        (body.sessionId && p.sessionId === body.sessionId));
    if (!targets.length) {
        // the run finished a moment ago (an app still showing it as working): it is stopped, that is what was asked
        const ended = [...endedRuns.values()].reverse().find(matches);
        if (ended) return sendJson(res, 200, { ended: ended.runId });
        return sendJson(res, 404, { error: 'No running Claude, Codex or Pi process with that runId, sessionId or pid.' });
    }
    const stopped = [];
    for (const p of targets) if (await stopProcess(p.pid, 'SIGTERM')) stopped.push(p.pid);
    sendJson(res, 202, { stopping: stopped });
}

// Models for the chat model picker. Claude takes aliases for the latest of each family
// or full model names; Codex's list is the one it caches from OpenAI.
// Pi lists the models it has credentials for (`pi --list-models`): with a DeepSeek key, deepseek-flash and
// deepseek-v4-pro. The list is cached, since Pi loads its whole model registry to print it.
const PI_THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
let piModelsCache = null;

function parsePiModels(text) {
    const list = [];
    for (const line of String(text).split('\n')) {
        const cols = line.trim().split(/\s{2,}/);
        if (cols.length < 5 || cols[0] === 'provider') continue;
        const [provider, model, , , thinking] = cols;
        if (!/^[A-Za-z0-9][\w.:/-]*$/.test(provider) || !/^[A-Za-z0-9][\w.:/\-[\]]*$/.test(model)) continue;
        list.push({ id: `${provider}/${model}`, label: model, description: provider, efforts: thinking === 'yes' ? PI_THINKING : [] });
    }
    return list;
}

async function piModels() {
    if (piModelsCache && Date.now() - piModelsCache.at < 10 * 60 * 1000) return piModelsCache.value;
    const bin = findAgentCli('pi');
    // Pi lists only providers it has a key for; the real key comes with each chat, so a placeholder lists DeepSeek's models.
    const out = bin ? await run(bin, ['--list-models'], 30000, { ...cliEnv(bin), DEEPSEEK_API_KEY: 'listing-only', ...piKeyEnv() }) : null;
    const list = out ? parsePiModels(out.stdout) : [];
    const def = config.piModel || PI_DEFAULT_MODEL;
    if (list.length && !list.some(m => m.id === def)) list.push({ id: def, label: def.split('/').pop(), description: 'default (no key for it yet)', efforts: PI_THINKING });
    // the default first; the cheap "flash" models before the rest
    list.sort((a, b) => (b.id === def) - (a.id === def) || /flash/i.test(b.id) - /flash/i.test(a.id));
    const value = { default: def, defaultEffort: null, models: list.length ? list : [{ id: def, label: def.split('/').pop(), efforts: PI_THINKING }] };
    piModelsCache = { at: Date.now(), value };
    return value;
}

async function models() {
    const claudeSettings = JSON.parse(await readText(path.join(HOME, '.claude', 'settings.json')) || '{}');
    const codexConfig = await readText(path.join(HOME, '.codex', 'config.toml')) || '';
    const tomlValue = key => new RegExp(`^${key}\\s*=\\s*"([^"]*)"`, 'm').exec(codexConfig.split(/^\[/m)[0])?.[1] || null;
    const codexCache = JSON.parse(await readText(path.join(HOME, '.codex', 'models_cache.json')) || '{}');
    return {
        claude: {
            default: claudeSettings.model || null,
            models: [
                { id: 'fable', label: 'Fable (latest)' },
                { id: 'opus', label: 'Opus (latest)' },
                { id: 'sonnet', label: 'Sonnet (latest)' },
                { id: 'haiku', label: 'Haiku (latest)' },
            ],
            efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        codex: {
            default: tomlValue('model'),
            defaultEffort: tomlValue('model_reasoning_effort'),
            models: (codexCache.models || []).filter(m => m.slug && m.visibility !== 'hide').map(m => ({
                id: m.slug,
                label: m.display_name || m.slug,
                description: m.description || null,
                efforts: (m.supported_reasoning_levels || []).map(l => l.effort),
                defaultEffort: m.default_reasoning_level || null,
            })),
        },
        pi: await piModels(),
        deepseek: { default: 'deepseek-flash', models: Object.entries(DEEPSEEK_MODELS).map(([id, label]) => ({ id, label, efforts: ['high', 'max'] })), efforts: ['high', 'max'] },
    };
}

// ---------------------------------------------------------------------------
// Sessions

async function* jsonLines(file) {
    const input = fs.createReadStream(file, { encoding: 'utf8' });
    for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
        if (!line) continue;
        try { yield JSON.parse(line); } catch {}
    }
}

function textOf(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.filter(b => ['text', 'input_text', 'output_text'].includes(b?.type)).map(b => b.text).join('\n');
}

async function firstLines(file, count) {
    const lines = [];
    for await (const event of jsonLines(file)) {
        lines.push(event);
        if (lines.length >= count) break;
    }
    return lines;
}

const cleanTitle = text => String(text || '').replace(/\s+/g, ' ').trim().slice(0, 120);

// What Claude Code's session picker shows: a /rename title, else its AI title, else a
// summary, else the first prompt. Also the model of the latest reply.
function claudeSessionInfo(events) {
    const info = { customTitle: null, aiTitle: null, summary: null, firstPrompt: null, lastPrompt: null, model: null, cwd: null };
    for (const event of events) {
        if (!info.cwd && typeof event.cwd === 'string') info.cwd = event.cwd;
        if (event.type === 'custom-title' && event.customTitle) info.customTitle = event.customTitle;
        else if (event.type === 'ai-title' && event.aiTitle) info.aiTitle = event.aiTitle;
        else if (event.type === 'summary' && event.summary) info.summary = event.summary;
        else if (event.type === 'last-prompt' && event.lastPrompt) info.lastPrompt = event.lastPrompt;
        else if (event.type === 'assistant' && event.message?.model && !event.message.model.startsWith('<')) info.model = event.message.model;
        else if (event.type === 'user' && !event.isMeta && !info.firstPrompt) {
            const text = textOf(event.message?.content);
            if (text && !/^<(command|local-command)/.test(text)) info.firstPrompt = text;
        }
    }
    return {
        title: cleanTitle(info.customTitle || info.aiTitle || info.summary || info.firstPrompt || info.lastPrompt),
        model: info.model,
        lastPrompt: info.lastPrompt ? cleanTitle(info.lastPrompt) : null,
        cwd: info.cwd,
    };
}

function codexSessionInfo(events) {
    const info = { model: null, effort: null, firstPrompt: null };
    for (const event of events) {
        const p = event.payload || {};
        if (event.type === 'turn_context') {
            if (p.model) info.model = p.model;
            if (p.effort) info.effort = p.effort;
        } else if (event.type === 'event_msg' && p.type === 'user_message' && p.message && !String(p.message).startsWith('[RunMyServers]') && !info.firstPrompt) {
            info.firstPrompt = String(p.message);
        } else if (event.type === 'codex-user' && event.text && !/^(<|# AGENTS\.md instructions|\[RunMyServers\])/.test(event.text) && !info.firstPrompt) { // not the context Codex adds, nor the app's own prompts
            // Codex also adds its own context as user messages wrapped in <tags>.
            info.firstPrompt = event.text;
        }
    }
    return info;
}

// Session files only grow, so a file's summary is reused until its size or mtime changes
// (the long sessions are several MB and the list is refreshed often).
const sessionInfoCache = new Map();

async function cachedSessionInfo(file, stat, summarize) {
    const key = `${stat.size}:${stat.mtimeMs}`;
    const hit = sessionInfoCache.get(file);
    if (hit?.key === key) return hit.info;
    const events = [];
    for await (const event of jsonLines(file)) {
        // Keep only the small records; message bodies are dropped to save memory.
        if (event.type === 'assistant') events.push({ type: 'assistant', cwd: event.cwd, message: { model: event.message?.model } });
        else if (event.type === 'user') {
            const content = event.message?.content;
            const text = typeof content === 'string' ? content : textOf(content);
            events.push({ type: 'user', isMeta: event.isMeta, cwd: event.cwd, message: { content: text.slice(0, 300) } });
        } else if (event.type === 'response_item') {
            const p = event.payload || {};
            if (p.type === 'message' && p.role === 'user') events.push({ type: 'codex-user', text: textOf(p.content).slice(0, 300) });
        } else if (event.type === 'message') { // Pi
            const m = event.message || {};
            events.push({ type: 'message', message: { role: m.role, provider: m.provider, model: m.model, content: m.role === 'user' ? textOf(m.content).slice(0, 300) : '' } });
        } else events.push(event);
    }
    const info = summarize(events);
    sessionInfoCache.set(file, { key, info });
    return info;
}

function claudeProjectsRoot() {
    return path.join(HOME, '.claude', 'projects');
}

// Session files of one folder, or of every folder when cwd is not given.
async function claudeSessionFiles(cwd) {
    const dirs = cwd ? [claudeProjectDir(cwd)]
        : (await fsp.readdir(claudeProjectsRoot()).catch(() => [])).map(d => path.join(claudeProjectsRoot(), d));
    const files = [];
    const seen = new Set(); // a folder linked under a second name (a moved project) holds the same sessions: read it once
    for (const dir of dirs) {
        const real = await fsp.realpath(dir).catch(() => null);
        if (!real || seen.has(real)) continue;
        seen.add(real);
        for (const name of await fsp.readdir(dir).catch(() => [])) {
            if (name.endsWith('.jsonl') && UUID_RE.test(name.slice(0, -6))) files.push(path.join(dir, name));
        }
    }
    return files;
}

async function listClaudeSessions(cwd) {
    const sessions = await Promise.all((await claudeSessionFiles(cwd)).map(async file => {
        const stat = await fsp.stat(file).catch(() => null);
        if (!stat) return null;
        const info = await cachedSessionInfo(file, stat, claudeSessionInfo);
        return { id: path.basename(file, '.jsonl'), title: info.title, cwd: info.cwd || cwd || null, model: info.model,
            lastPrompt: info.lastPrompt, updatedAt: stat.mtime.toISOString(), sizeBytes: stat.size };
    }));
    return sessions.filter(Boolean).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

async function findClaudeSession(id) {
    const file = (await claudeSessionFiles(null)).find(f => path.basename(f, '.jsonl') === id);
    if (!file) return null;
    const stat = await fsp.stat(file);
    return { file, cwd: (await cachedSessionInfo(file, stat, claudeSessionInfo)).cwd };
}

async function codexSessionFiles() {
    const root = path.join(HOME, '.codex', 'sessions');
    const files = [];
    async function walk(dir, depth) {
        for (const entry of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory() && depth < 3) await walk(full, depth + 1);
            else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(full);
        }
    }
    await walk(root, 0);
    return files;
}

async function listCodexSessions(cwd) {
    const names = new Map();
    const index = path.join(HOME, '.codex', 'session_index.jsonl');
    if (await fsp.stat(index).catch(() => null)) {
        for await (const entry of jsonLines(index)) if (entry.id) names.set(entry.id, entry.thread_name);
    }
    const sessions = [];
    for (const file of await codexSessionFiles()) {
        const [meta] = await firstLines(file, 1);
        const payload = meta?.payload || {};
        if (meta?.type !== 'session_meta' || (cwd && payload.cwd !== cwd)) continue;
        const stat = await fsp.stat(file);
        const id = payload.id || payload.session_id;
        const info = await cachedSessionInfo(file, stat, codexSessionInfo);
        if (!names.get(id) && !info.firstPrompt && !info.model) continue; // header only, never used
        sessions.push({ id, title: cleanTitle(names.get(id) || info.firstPrompt), cwd: payload.cwd || null, model: info.model, effort: info.effort,
            updatedAt: stat.mtime.toISOString(), sizeBytes: stat.size });
    }
    return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

// Pi: ~/.pi/agent/sessions/--<folder>--/<time>_<id>.jsonl, a "session" header (id, cwd) and then entries.
function piSessionInfo(events) {
    const info = { id: null, cwd: null, name: null, firstPrompt: null, model: null, effort: null };
    for (const event of events) {
        if (event.type === 'session') { info.id = event.id || null; info.cwd = event.cwd || null; }
        else if (event.type === 'session_info') info.name = event.name || null;
        else if (event.type === 'model_change' && event.modelId) info.model = event.provider ? `${event.provider}/${event.modelId}` : event.modelId;
        else if (event.type === 'thinking_level_change' && event.thinkingLevel) info.effort = event.thinkingLevel;
        else if (event.type === 'message') {
            const m = event.message || {};
            if (m.role === 'user' && !info.firstPrompt && m.content) info.firstPrompt = typeof m.content === 'string' ? m.content : textOf(m.content);
            else if (m.role === 'assistant' && m.model) info.model = m.provider ? `${m.provider}/${m.model}` : m.model;
        }
    }
    return { id: info.id, cwd: info.cwd, title: cleanTitle(info.name || info.firstPrompt), model: info.model, effort: info.effort };
}

function piSessionsRoot() {
    return process.env.PI_CODING_AGENT_SESSION_DIR || path.join(HOME, '.pi', 'agent', 'sessions');
}

async function piSessionFiles() {
    const files = [];
    for (const dir of await fsp.readdir(piSessionsRoot(), { withFileTypes: true }).catch(() => [])) {
        if (!dir.isDirectory()) continue;
        const full = path.join(piSessionsRoot(), dir.name);
        for (const name of await fsp.readdir(full).catch(() => [])) if (name.endsWith('.jsonl')) files.push(path.join(full, name));
    }
    return files;
}

async function listPiSessions(cwd) {
    const sessions = await Promise.all((await piSessionFiles()).map(async file => {
        const stat = await fsp.stat(file).catch(() => null);
        if (!stat) return null;
        const info = await cachedSessionInfo(file, stat, piSessionInfo);
        if (!info.id || !UUID_RE.test(info.id) || (cwd && info.cwd !== cwd) || (!info.title && !info.model)) return null;
        return { id: info.id, title: info.title, cwd: info.cwd, model: info.model, effort: info.effort, file,
            updatedAt: stat.mtime.toISOString(), sizeBytes: stat.size };
    }));
    return sessions.filter(Boolean).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

async function findPiSession(id) {
    const file = (await piSessionFiles()).find(f => f.endsWith(`_${id}.jsonl`) || path.basename(f) === `${id}.jsonl`);
    if (!file) return null;
    const [header] = await firstLines(file, 1);
    return { file, cwd: header?.type === 'session' ? header.cwd || null : null };
}

// A simplified transcript: user and assistant text, tool calls and their results.
async function sessionMessages(provider, id, limit) {
    if (provider === 'deepseek') return readDeepSeekMessages(id, limit);
    let file;
    if (provider === 'claude') {
        file = (await findClaudeSession(id))?.file;
    } else if (provider === 'pi') {
        file = (await findPiSession(id))?.file;
    } else {
        file = (await codexSessionFiles()).find(f => f.endsWith(`${id}.jsonl`));
    }
    if (!file || !(await fsp.stat(file).catch(() => null))) return null;
    const messages = [];
    const push = message => {
        messages.push(message);
        if (messages.length > limit) messages.shift();
    };
    for await (const event of jsonLines(file)) {
        const at = event.timestamp || null;
        if (provider === 'claude') {
            if (!['user', 'assistant'].includes(event.type) || event.isMeta) continue;
            const content = event.message?.content;
            if (typeof content === 'string') { push({ at, role: event.type, type: 'text', text: content }); continue; }
            for (const block of content || []) {
                if (block.type === 'text' && block.text) push({ at, role: event.type, type: 'text', text: block.text });
                else if (block.type === 'tool_use') push({ at, role: 'assistant', type: 'tool_use', id: block.id, name: block.name, input: block.input });
                else if (block.type === 'tool_result') {
                    const output = typeof block.content === 'string' ? block.content : textOf(block.content);
                    push({ at, role: 'tool', type: 'tool_result', id: block.tool_use_id, isError: Boolean(block.is_error), output: output.slice(0, 20000) });
                }
            }
        } else if (provider === 'pi') {
            if (event.type !== 'message') continue;
            const m = event.message || {};
            if (m.role === 'user') push({ at, role: 'user', type: 'text', text: typeof m.content === 'string' ? m.content : textOf(m.content) });
            else if (m.role === 'assistant') {
                for (const block of m.content || []) {
                    if (block.type === 'text' && block.text) push({ at, role: 'assistant', type: 'text', text: block.text });
                    else if (block.type === 'toolCall') push({ at, role: 'assistant', type: 'tool_use', id: block.id, name: block.name, input: block.arguments });
                }
                if (m.stopReason === 'error' && m.errorMessage) push({ at, role: 'assistant', type: 'text', text: `Error: ${m.errorMessage}` });
            } else if (m.role === 'toolResult') {
                push({ at, role: 'tool', type: 'tool_result', id: m.toolCallId, isError: Boolean(m.isError), output: textOf(m.content).slice(0, 20000) });
            }
        } else if (event.type === 'response_item') {
            const p = event.payload || {};
            if (p.type === 'message' && ['user', 'assistant'].includes(p.role)) push({ at, role: p.role, type: 'text', text: textOf(p.content) });
            else if (p.type === 'function_call' || p.type === 'local_shell_call') push({ at, role: 'assistant', type: 'tool_use', id: p.call_id, name: p.name || p.type, input: p.arguments ?? p.action });
            else if (p.type === 'function_call_output') push({ at, role: 'tool', type: 'tool_result', id: p.call_id, output: String(typeof p.output === 'string' ? p.output : JSON.stringify(p.output)).slice(0, 20000) });
        }
    }
    return messages;
}

// ---------------------------------------------------------------------------
// Subscription usage (the 5-hour and weekly limits)

// Usage belongs to the Anthropic account, not to the server, and Anthropic rate-limits
// this endpoint per account (429). So: ask at most every 5 minutes, back off after a
// failure, and keep serving the last good figures (marked stale) in the meantime.
const USAGE_CACHE_MS = 5 * 60 * 1000;
const USAGE_BACKOFF_MS = [2, 5, 10, 20, 30].map(m => m * 60 * 1000);
let claudeUsageCache = null;
let claudeUsageLastGood = null;
let claudeUsageFailures = 0;

function usageWindow(percent, resetsAt, windowMinutes, now = Date.now()) {
    if (percent == null) return null;
    const resets = resetsAt ? new Date(resetsAt) : null;
    // A window that has already reset is at zero until the next request uses it.
    const expired = Boolean(resets && resets.getTime() <= now);
    return { percent: expired ? 0 : Number(percent), resetsAt: resets ? resets.toISOString() : null, windowMinutes };
}

// Same data as Claude Code's /usage: Anthropic's OAuth usage endpoint with the CLI's login.
function parseClaudeUsage(body, now = Date.now()) {
    const window = (w, minutes) => (w ? usageWindow(w.utilization_precise ?? w.utilization, w.resets_at, minutes, now) : null);
    const weeklyModels = {};
    for (const [key, name] of [['seven_day_opus', 'opus'], ['seven_day_sonnet', 'sonnet']]) {
        if (body[key]) weeklyModels[name] = window(body[key], 10080);
    }
    return {
        fiveHour: window(body.five_hour, 300),
        weekly: window(body.seven_day, 10080),
        weeklyModels,
        extraUsage: body.extra_usage ? { enabled: Boolean(body.extra_usage.is_enabled), spendLimitReached: Boolean(body.extra_usage.spend_limit_reached) } : null,
    };
}

function httpsJson(url, headers, timeout = 10000) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, { headers, timeout }, res => {
            let data = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { data += chunk; });
            res.on('end', () => {
                if (res.statusCode !== 200) return reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode }));
                try { resolve(JSON.parse(data)); } catch (error) { reject(error); }
            });
        });
        req.on('timeout', () => req.destroy(new Error('timed out')));
        req.on('error', reject);
    });
}

async function readClaudeCredentials() {
    // Claude Code rewrites this file when it refreshes its token; read again if caught mid-write.
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const value = JSON.parse(await readText(path.join(HOME, '.claude', '.credentials.json')) || 'null')?.claudeAiOauth;
            if (value?.accessToken) return value;
        } catch {}
        await new Promise(resolve => setTimeout(resolve, 200));
    }
    return null;
}

function usageFailure(account, error, hint = '') {
    const wait = USAGE_BACKOFF_MS[Math.min(claudeUsageFailures, USAGE_BACKOFF_MS.length - 1)];
    claudeUsageFailures += 1;
    const message = `Usage request failed: ${error.message}.${hint}`;
    const value = claudeUsageLastGood
        ? { ...claudeUsageLastGood, stale: true, error: message }
        : { available: false, ...account, error: message };
    claudeUsageCache = { at: Date.now() - USAGE_CACHE_MS + wait, value };
    return value;
}

async function claudeUsage() {
    if (claudeUsageCache && Date.now() - claudeUsageCache.at < USAGE_CACHE_MS) return claudeUsageCache.value;
    // The CLI's own login can read usage; a setup-token may not be allowed to, so it is the fallback.
    const fileCredentials = await readClaudeCredentials();
    const storedToken = readAuth().claudeOauthToken;
    const credentials = fileCredentials || (storedToken ? { accessToken: storedToken } : null);
    if (!credentials?.accessToken) {
        const value = { available: false, error: 'Claude Code is not logged in with a subscription on this server (send /login, or store the shared token with POST /v1/auth).' };
        claudeUsageCache = { at: Date.now() - USAGE_CACHE_MS + 60 * 1000, value }; // look again in a minute
        return value;
    }
    const account = { plan: credentials.subscriptionType || null, tier: credentials.rateLimitTier || null };
    try {
        const body = await httpsJson('https://api.anthropic.com/api/oauth/usage', {
            Authorization: `Bearer ${credentials.accessToken}`,
            'anthropic-beta': 'oauth-2025-04-20',
            'Content-Type': 'application/json',
        });
        const value = { available: true, ...account, ...parseClaudeUsage(body), checkedAt: new Date().toISOString() };
        claudeUsageLastGood = value;
        claudeUsageFailures = 0;
        claudeUsageCache = { at: Date.now(), value };
        return value;
    } catch (error) {
        const hint = error.status === 429 ? ' Anthropic limits how often usage can be read per account; trying again later.'
            : !fileCredentials && [401, 403].includes(error.status) ? ' The shared setup-token cannot read usage; chats still work with it.'
            : error.status === 401 ? ' The login token expired; any Claude chat on this server refreshes it.' : '';
        return usageFailure(account, error, hint);
    }
}

// Codex has no usage endpoint; every run records the limits it saw in its session file.
function parseCodexRateLimits(limits, now = Date.now()) {
    const window = w => (w ? usageWindow(w.used_percent, w.resets_at ? w.resets_at * 1000 : null, w.window_minutes, now) : null);
    const windows = [limits.primary, limits.secondary].filter(Boolean);
    const find = minutes => window(windows.find(w => w.window_minutes === minutes));
    return { plan: limits.plan_type || null, fiveHour: find(300), weekly: find(10080), limitReached: limits.rate_limit_reached_type || null };
}

async function codexUsage() {
    const files = await Promise.all((await codexSessionFiles()).map(async f => ({ f, stat: await fsp.stat(f).catch(() => null) })));
    files.sort((a, b) => (b.stat?.mtimeMs || 0) - (a.stat?.mtimeMs || 0));
    for (const { f, stat } of files.slice(0, 20)) {
        if (!stat) continue;
        const handle = await fsp.open(f, 'r');
        try {
            // the dashboard asks every 10 s during a Codex chat: the end of the newest file nearly always has it
            for (const size of [256 * 1024, 4 * 1024 * 1024]) {
                const length = Math.min(stat.size, size);
                const buffer = Buffer.alloc(length);
                await handle.read(buffer, 0, length, stat.size - length);
                const lines = buffer.toString('utf8').split('\n').reverse();
                for (const line of lines) {
                    if (!line.includes('"rate_limits"')) continue;
                    let event;
                    try { event = JSON.parse(line); } catch { continue; }
                    const limits = event.payload?.rate_limits;
                    // Codex also logs other limit ids (e.g. "premium") with no windows right after the real one: skip those
                    if (!limits || (!limits.primary && !limits.secondary)) continue;
                    return { available: true, ...parseCodexRateLimits(limits), checkedAt: event.timestamp || stat.mtime.toISOString(), source: 'last Codex run' };
                }
                if (length === stat.size) break;
            }
        } finally {
            await handle.close();
        }
    }
    return { available: false, error: 'No Codex run has recorded its limits on this server yet.' };
}

async function usage() {
    const [claude, codex] = await Promise.all([
        claudeUsage().catch(error => ({ available: false, error: error.message })),
        codexUsage().catch(error => ({ available: false, error: error.message })),
    ]);
    return { claude, codex };
}

// ---------------------------------------------------------------------------
// Server

// Folders for the working-folder picker.
async function listDirs(dir) {
    const real = await fsp.realpath(dir).catch(() => null);
    const stat = real && await fsp.stat(real).catch(() => null);
    if (!stat?.isDirectory()) return null;
    const entries = await fsp.readdir(real, { withFileTypes: true }).catch(() => []);
    const dirs = [];
    for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const full = path.join(real, entry.name);
        if (entry.isSymbolicLink() && !(await fsp.stat(full).catch(() => null))?.isDirectory()) continue;
        dirs.push({ name: entry.name, path: full, hidden: entry.name.startsWith('.'),
            git: fs.existsSync(path.join(full, '.git')) });
    }
    dirs.sort((x, y) => Number(x.hidden) - Number(y.hidden) || x.name.localeCompare(y.name));
    return { path: real, parent: real === '/' ? null : path.dirname(real), dirs: dirs.slice(0, 1000) };
}

// Folders that already have sessions, with counts, plus suggested ones: the
// configured folders and the git checkouts directly inside them.
async function projects() {
    const [claude, codex, pi, deepseek] = await Promise.all([listClaudeSessions(null), listCodexSessions(null), listPiSessions(null), listDeepSeekSessions(null)]);
    const used = new Map();
    for (const [provider, list] of [['claude', claude], ['codex', codex], ['pi', pi], ['deepseek', deepseek]]) {
        for (const s of list) {
            if (!s.cwd) continue;
            const entry = used.get(s.cwd) || { path: s.cwd, claudeSessions: 0, codexSessions: 0, piSessions: 0, deepseekSessions: 0, updatedAt: s.updatedAt };
            entry[`${provider}Sessions`] += 1;
            if (s.updatedAt > entry.updatedAt) entry.updatedAt = s.updatedAt;
            used.set(s.cwd, entry);
        }
    }
    const suggested = new Set();
    for (const dir of [config.defaultCwd, ...config.suggestedDirs]) {
        const listing = await listDirs(dir);
        if (!listing) continue;
        suggested.add(listing.path);
        for (const d of listing.dirs) if (d.git) suggested.add(d.path);
    }
    return {
        defaultCwd: config.defaultCwd,
        withSessions: [...used.values()].sort((x, y) => y.updatedAt.localeCompare(x.updatedAt)),
        suggested: [...suggested],
    };
}

// ---------------------------------------------------------------------------
// Logins for Claude Code and Codex
//
// Claude: one long-lived token from `claude setup-token` (made once, on any machine)
// works on every server at the same time. The homepage sends it with POST /v1/auth;
// it is kept root-only in /etc/aisystem/auth.json and given to each Claude run as
// CLAUDE_CODE_OAUTH_TOKEN. Codex: the homepage can send a ChatGPT auth.json the
// same way. Either CLI can also be logged in from the chat: a message that is
// exactly "/login" starts the CLI's own login and streams its link (and code).

const AUTH_FILE = path.join(CONFIG_DIR, 'auth.json');
const LOGIN_TIMEOUT_MS = 15 * 60 * 1000;
const logins = new Map(); // provider -> pending login

function readAuth() {
    try { return JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8')); } catch { return {}; }
}

function writeAuth(auth) {
    fs.writeFileSync(`${AUTH_FILE}.tmp`, `${JSON.stringify(auth, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(`${AUTH_FILE}.tmp`, AUTH_FILE);
}

// API keys for Pi, by provider, kept in auth.json like the Claude token. They are given to Pi
// runs only, never to Claude Code or Codex (an OPENAI_API_KEY would change how Codex logs in).
const PI_KEY_ENV = { deepseek: 'DEEPSEEK_API_KEY', openrouter: 'OPENROUTER_API_KEY', openai: 'OPENAI_API_KEY',
    anthropic: 'ANTHROPIC_API_KEY', gemini: 'GEMINI_API_KEY', groq: 'GROQ_API_KEY', mistral: 'MISTRAL_API_KEY', xai: 'XAI_API_KEY' };

// {"deepseek": "sk-..."} from the X-Pi-Api-Keys header -> {DEEPSEEK_API_KEY: "sk-..."}; anything unknown is ignored.
function piKeysFromHeader(value) {
    let keys;
    try { keys = JSON.parse(String(value || '{}')); } catch { return {}; }
    if (!keys || typeof keys !== 'object' || Array.isArray(keys)) return {};
    return Object.fromEntries(Object.entries(keys)
        .filter(([name, key]) => PI_KEY_ENV[name] && typeof key === 'string' && /^[\x21-\x7e]{8,500}$/.test(key.trim()))
        .map(([name, key]) => [PI_KEY_ENV[name], key.trim()]));
}

function piKeyEnv() {
    const keys = readAuth().apiKeys || {};
    return Object.fromEntries(Object.entries(keys).filter(([name, key]) => PI_KEY_ENV[name] && key).map(([name, key]) => [PI_KEY_ENV[name], key]));
}

// Pi's own ~/.pi/agent/auth.json counts too (someone ran /login in Pi on the server).
function piOwnLogins() {
    try { return Object.keys(JSON.parse(fs.readFileSync(path.join(HOME, '.pi', 'agent', 'auth.json'), 'utf8')) || {}); } catch { return []; }
}

// The environment every Claude/Codex process gets.
function cliEnv(bin) {
    const env = { ...process.env, HOME, PATH: agentPath(bin) };
    const token = readAuth().claudeOauthToken;
    if (token) env.CLAUDE_CODE_OAUTH_TOKEN = token;
    return env;
}

function runCli(file, args, timeout = 15000) {
    return new Promise(resolve => {
        execFile(file, args, { timeout, env: cliEnv(file), cwd: HOME, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
            resolve({ ok: !error, stdout: String(stdout || ''), stderr: String(stderr || '') });
        });
    });
}

const CLAUDE_TOKEN_RE = /^sk-ant-[A-Za-z0-9_-]{20,500}$/;

function validateAuthBody(body) {
    if (!body || typeof body !== 'object') return 'Body must be a JSON object.';
    const { claudeOauthToken, codexAuthJson, apiKeys } = body;
    if (claudeOauthToken === undefined && codexAuthJson === undefined && apiKeys === undefined) return 'Send claudeOauthToken, codexAuthJson and/or apiKeys.';
    if (apiKeys !== undefined) {
        if (!apiKeys || typeof apiKeys !== 'object' || Array.isArray(apiKeys) || !Object.keys(apiKeys).length) return 'apiKeys must be an object like {"deepseek": "sk-..."}.';
        for (const [name, key] of Object.entries(apiKeys)) {
            if (!PI_KEY_ENV[name]) return `apiKeys: unknown provider "${name}" (one of ${Object.keys(PI_KEY_ENV).join(', ')}).`;
            if (key !== null && !(typeof key === 'string' && /^[\x21-\x7e]{8,500}$/.test(key.trim()))) return `apiKeys.${name} must be the API key, or null to remove it.`;
        }
    }
    if (claudeOauthToken !== undefined && claudeOauthToken !== null &&
        !(typeof claudeOauthToken === 'string' && CLAUDE_TOKEN_RE.test(claudeOauthToken.trim()))) {
        return 'claudeOauthToken must be the sk-ant-... token printed by `claude setup-token`, or null to remove it.';
    }
    if (codexAuthJson !== undefined && !(codexAuthJson && typeof codexAuthJson === 'object' && !Array.isArray(codexAuthJson) &&
        (codexAuthJson.tokens || codexAuthJson.OPENAI_API_KEY))) {
        return 'codexAuthJson must be the contents of a logged-in ~/.codex/auth.json.';
    }
    return null;
}

async function authStatus() {
    const claudeBin = findAgentCli('claude');
    const codexBin = findAgentCli('codex');
    const stored = readAuth();
    const claude = { installed: Boolean(claudeBin), path: claudeBin, loggedIn: false, method: null, tokenStored: Boolean(stored.claudeOauthToken),
        tokenStoredAt: stored.claudeOauthTokenAt || null, loginPending: logins.has('claude') };
    const codex = { installed: Boolean(codexBin), path: codexBin, loggedIn: false, method: null, loginPending: logins.has('codex') };
    const piBin = findAgentCli('pi');
    const piKeys = Object.keys(stored.apiKeys || {}).filter(k => stored.apiKeys[k]);
    const piLogins = piOwnLogins();
    const pi = { installed: Boolean(piBin), path: piBin, loggedIn: piKeys.length > 0 || piLogins.length > 0, method: 'api-key',
        keys: piKeys, piLogins, defaultModel: config.piModel || PI_DEFAULT_MODEL };
    const [c, x] = await Promise.all([
        claudeBin ? runCli(claudeBin, ['auth', 'status']) : null,
        codexBin ? runCli(codexBin, ['login', 'status']) : null,
    ]);
    if (c) {
        try {
            const s = JSON.parse(c.stdout);
            claude.loggedIn = Boolean(s.loggedIn);
            claude.method = s.authMethod || null;
        } catch {
            claude.error = (c.stderr || c.stdout).trim().slice(-300) || null;
        }
        if (stored.claudeOauthToken) { claude.loggedIn = true; claude.method = 'setup-token'; }
    }
    if (x) {
        const text = `${x.stdout}\n${x.stderr}`.trim();
        codex.loggedIn = x.ok && !/not logged in/i.test(text);
        codex.method = /chatgpt/i.test(text) ? 'chatgpt' : /api key/i.test(text) ? 'api-key' : null;
        if (!codex.loggedIn) codex.error = text.slice(-300) || null;
    }
    const dsh = findAgentCli('deepseek');
    return { claude, codex, pi, deepseek: { installed: Boolean(dsh), path: dsh, loggedIn: piKeys.includes('deepseek'), method: 'api-key' } };
}

async function setAuth(req, res) {
    const body = await readBody(req);
    const problem = validateAuthBody(body);
    if (problem) return sendJson(res, 400, { error: problem });
    const backups = path.join(CONFIG_DIR, 'backups');
    fs.mkdirSync(backups, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, 'Z');
    if (body.claudeOauthToken !== undefined) {
        const auth = readAuth();
        if (body.claudeOauthToken === null) {
            delete auth.claudeOauthToken;
            delete auth.claudeOauthTokenAt;
        } else {
            auth.claudeOauthToken = body.claudeOauthToken.trim();
            auth.claudeOauthTokenAt = new Date().toISOString();
        }
        writeAuth(auth);
    }
    if (body.codexAuthJson !== undefined) {
        const file = path.join(HOME, '.codex', 'auth.json');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        if (fs.existsSync(file)) fs.copyFileSync(file, path.join(backups, `codex-auth.json.${stamp}`));
        fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(body.codexAuthJson, null, 2)}\n`, { mode: 0o600 });
        fs.renameSync(`${file}.tmp`, file);
    }
    if (body.apiKeys !== undefined) {
        const auth = readAuth();
        auth.apiKeys = { ...(auth.apiKeys || {}) };
        for (const [name, key] of Object.entries(body.apiKeys)) {
            if (key === null) delete auth.apiKeys[name];
            else auth.apiKeys[name] = key.trim();
        }
        auth.apiKeysAt = new Date().toISOString();
        writeAuth(auth);
        piModelsCache = null; // the model list depends on the keys
    }
    claudeUsageCache = null;
    sendJson(res, 200, await authStatus());
}

const stripAnsi = text => String(text).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, '').replace(/\r/g, '');

// The link to open and, for Codex, the one-time code, from the CLI's login output.
function loginHints(text) {
    const clean = stripAnsi(text);
    const url = /https:\/\/\S+/.exec(clean)?.[0] || null;
    const code = /\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/.exec(clean)?.[0] || null;
    return { url, code, waitingForCode: /paste code/i.test(clean) };
}

// While a Claude login waits, the next chat message that looks like its code goes to it.
function isLoginCode(message) {
    const text = String(message || '').trim();
    return text.length >= 10 && text.length <= 4096 && !/\s/.test(text) && !text.startsWith('/');
}

function streamResponse(res, runId) {
    if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', 'X-Run-Id': runId });
    let open = true;
    res.on('close', () => { open = false; });
    return event => { if (open && !res.writableEnded) res.write(`${JSON.stringify(event)}\n`); };
}

// Starts the CLI's login. Events: edge_api_run, edge_api_login (state, text, url, code), edge_api_exit.
async function startLogin(provider, res) {
    if (provider === 'pi' || provider === 'deepseek') { // These agents run on API keys, which the homepage stores (POST /v1/auth {"apiKeys"})
        const runId = crypto.randomUUID();
        const emit = streamResponse(res, runId);
        emit({ type: 'edge_api_run', runId, provider, cwd: HOME, hostname: os.hostname(), login: true });
        emit({ type: 'edge_api_login', provider, state: 'failed',
            text: 'Add a DeepSeek API key in Settings → My CLIs.' });
        emit({ type: 'edge_api_exit', runId, sessionId: null, code: null, login: 'failed' });
        return res.end();
    }
    let bin = findAgentCli(provider);
    const installRunId = crypto.randomUUID();
    if (!bin) {
        const emit = streamResponse(res, installRunId);
        emit({ type: 'edge_api_run', runId: installRunId, provider, cwd: HOME, hostname: os.hostname(), login: true });
        await installMissingClis(installRunId, emit);
        bin = findAgentCli(provider);
        if (!bin) {
            emit({ type: 'edge_api_exit', runId: installRunId, sessionId: null, code: null, install: 'failed' });
            if (!res.writableEnded) res.end();
            return;
        }
    }
    const previous = logins.get(provider);
    if (previous) previous.child.kill('SIGTERM');

    const runId = installRunId; // same id as an installation that ran first on this stream
    const args = provider === 'claude' ? ['auth', 'login', '--claudeai'] : ['login', '--device-auth'];
    const env = cliEnv(bin);
    delete env.CLAUDE_CODE_OAUTH_TOKEN; // log in the CLI itself, not the stored token
    const child = spawn(bin, args, { cwd: HOME, env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.on('error', () => {});
    const login = { runId, provider, child, output: '', url: null, code: null, waitingForCode: false, write: null, res: null };
    logins.set(provider, login);
    runs.set(runId, { runId, provider, cwd: HOME, sessionId: null, startedAt: new Date().toISOString(), child, login: true });
    const timer = setTimeout(() => child.kill('SIGTERM'), LOGIN_TIMEOUT_MS);

    const attach = response => {
        login.res = response;
        login.write = streamResponse(response, runId);
    };
    login.attach = attach;
    const alreadyStarted = res.headersSent; // an installation already opened this stream
    attach(res);
    if (!alreadyStarted) login.write({ type: 'edge_api_run', runId, provider, cwd: HOME, hostname: os.hostname(), login: true });
    login.write({ type: 'edge_api_login', provider, state: 'started',
        text: provider === 'claude' ? 'Starting the Claude Code login…' : 'Starting the Codex login…' });

    const onOutput = chunk => {
        const text = stripAnsi(chunk);
        login.output = (login.output + text).slice(-20000);
        if (text.trim()) login.write({ type: 'edge_api_login', provider, state: 'output', text });
        const hints = loginHints(login.output);
        if ((hints.url && hints.url !== login.url) || (hints.code && hints.code !== login.code)) {
            login.url = hints.url;
            login.code = hints.code;
            login.write({ type: 'edge_api_login', provider, state: 'open_url', url: login.url, code: login.code,
                text: provider === 'claude'
                    ? `Open this link, sign in, then send the code it shows as your next message:\n${login.url}`
                    : `Open this link and enter the code ${login.code}:\n${login.url}\nThis finishes by itself once you approve it.` });
        }
        if (provider === 'claude' && hints.waitingForCode && !login.waitingForCode) {
            login.waitingForCode = true;
            login.write({ type: 'edge_api_login', provider, state: 'waiting_for_code', url: login.url,
                text: 'Waiting for the code: send it as your next message.' });
            // End this response so the chat lets the user type the code.
            login.write({ type: 'edge_api_exit', runId, sessionId: null, code: null, login: 'waiting_for_code' });
            if (!login.res.writableEnded) login.res.end();
        }
    };
    child.stdout.on('data', onOutput);
    child.stderr.on('data', onOutput);
    child.on('error', error => onOutput(`\n${error.message}\n`));
    child.on('close', async code => {
        clearTimeout(timer);
        runs.delete(runId);
        if (logins.get(provider) === login) logins.delete(provider);
        claudeUsageCache = null;
        const status = (await authStatus().catch(() => null))?.[provider];
        const ok = code === 0 && (status ? status.loggedIn : true);
        login.write({ type: 'edge_api_login', provider, state: ok ? 'succeeded' : 'failed',
            text: ok ? `${provider === 'claude' ? 'Claude Code' : 'Codex'} is logged in on this server.`
                : `The login did not finish (exit ${code}). Send /login to try again.\n${login.output.trim().slice(-500)}` });
        login.write({ type: 'edge_api_exit', runId, sessionId: null, code, login: ok ? 'succeeded' : 'failed' });
        if (login.res && !login.res.writableEnded) login.res.end();
        maybeRestart();
    });
}

// The code for a Claude login that is waiting for it.
function sendLoginCode(login, code, res) {
    login.attach(res);
    login.waitingForCode = false;
    login.output = ''; // so the earlier "Paste code" prompt is not taken for a new one
    login.write({ type: 'edge_api_run', runId: login.runId, provider: login.provider, cwd: HOME, hostname: os.hostname(), login: true });
    login.write({ type: 'edge_api_login', provider: login.provider, state: 'checking_code', text: 'Checking the code…' });
    login.child.stdin.write(`${code.trim()}\n`);
}

// ---------------------------------------------------------------------------
// Version and self-update
//
// VERSION (in the repo) is bumped on every push. GET /v1/version reports the running
// version, the one on disk, and (?check=1, a git fetch) the newest on GitHub.
// POST /v1/update runs `install.sh update` as its own systemd unit, outside this
// service, so the restart at its end cannot kill it; its output is streamed.

const RUNNING_VERSION = readVersionSync();
const UPDATE_DIR = '/var/lib/aisystem/update';
const UPDATE_UNIT = 'aisystem-update';
const FETCH_CACHE_MS = 2 * 60 * 1000;
let remoteVersionCache = null;

function readVersionSync() {
    try { return fs.readFileSync(path.join(SELF_DIR, 'VERSION'), 'utf8').trim() || null; } catch { return null; }
}

// Compares "1.2.10" and "1.10.0" as versions: negative, zero or positive.
function compareVersions(a, b) {
    const parts = v => String(v || '0').replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
    const [x, y] = [parts(a), parts(b)];
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
        if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
    }
    return 0;
}

const git = (args, timeout = 20000) => run('git', ['-C', SELF_DIR, ...args], timeout);

async function remoteVersion(check) {
    if (!check || (remoteVersionCache && Date.now() - remoteVersionCache.at < FETCH_CACHE_MS)) return remoteVersionCache?.value || null;
    let fetched = await git(['fetch', '--quiet', 'origin']);
    if (!fetched.ok) { // no GitHub SSH key on this server: the public repository over HTTPS works everywhere
        const origin = await git(['remote', 'get-url', 'origin']);
        const m = /^(?:ssh:\/\/)?git@github\.com[:/](.+)$/.exec(origin.stdout.trim());
        if (m) {
            await git(['remote', 'set-url', 'origin', `https://github.com/${m[1]}`]);
            fetched = await git(['fetch', '--quiet', 'origin']);
        }
    }
    const [version, commit, behind] = await Promise.all([
        git(['show', '@{u}:VERSION']), git(['log', '-1', '--format=%h %cI %s', '@{u}']), git(['rev-list', '--count', 'HEAD..@{u}']),
    ]);
    const value = {
        latestVersion: version.ok ? version.stdout.trim() : null,
        latestCommit: commit.ok ? commit.stdout.trim() : null,
        behindCommits: behind.ok ? Number(behind.stdout.trim()) : null,
        fetchError: fetched.ok ? null : (fetched.stderr.trim().slice(-300) || 'git fetch failed'),
        checkedAt: new Date().toISOString(),
    };
    remoteVersionCache = { at: Date.now(), value };
    return value;
}

async function updateState() {
    const [active, exit, started] = await Promise.all([
        run('systemctl', ['is-active', `${UPDATE_UNIT}.service`]), readText(path.join(UPDATE_DIR, 'exit')), readText(path.join(UPDATE_DIR, 'started')),
    ]);
    const running = active.stdout.trim() === 'active' || active.stdout.trim() === 'activating';
    return { running, startedAt: started ? started.trim() : null, exitCode: running || exit === null ? null : Number(exit.trim()) };
}

async function versionInfo(check) {
    const [commit, remote, update, dirty] = await Promise.all([
        git(['log', '-1', '--format=%h %cI %s']), remoteVersion(check), updateState(), git(['status', '--porcelain', '--untracked-files=no']),
    ]);
    const installedVersion = readVersionSync();
    const info = {
        version: RUNNING_VERSION, installedVersion, commit: commit.ok ? commit.stdout.trim() : null,
        // Installed but not running yet: the restart waits for running chats.
        restartPending: installedVersion !== RUNNING_VERSION || fs.existsSync(RESTART_FLAG),
        localEdits: dirty.ok && dirty.stdout.trim() !== '',
        ...(remote || { latestVersion: null, latestCommit: null, behindCommits: null, checkedAt: null }),
        update,
    };
    info.updateAvailable = Boolean(info.latestVersion && compareVersions(info.latestVersion, installedVersion) > 0) ||
        Boolean(info.behindCommits);
    return info;
}

async function startUpdate(req, res) {
    const body = await readBody(req);
    if ((await updateState()).running) return sendJson(res, 409, { error: 'An update is already running.', ...(await versionInfo(false)) });
    fs.mkdirSync(UPDATE_DIR, { recursive: true, mode: 0o700 });
    const log = path.join(UPDATE_DIR, 'log');
    fs.writeFileSync(log, '');
    fs.rmSync(path.join(UPDATE_DIR, 'exit'), { force: true });
    fs.writeFileSync(path.join(UPDATE_DIR, 'started'), `${new Date().toISOString()}\n`);
    const force = body.force === true ? ' --force' : '';
    const command = `${path.join(SELF_DIR, 'install.sh')} update${force} >>${log} 2>&1; echo $? >${path.join(UPDATE_DIR, 'exit')}`;
    await run('systemctl', ['reset-failed', `${UPDATE_UNIT}.service`]);
    const started = await run('systemd-run', ['--quiet', `--unit=${UPDATE_UNIT}`, '--collect', '--setenv=HOME=/root', '/bin/bash', '-c', command]);
    if (!started.ok) return sendJson(res, 500, { error: `Could not start the update: ${started.stderr.trim()}` });

    const runId = crypto.randomUUID();
    const emit = streamResponse(res, runId);
    emit({ type: 'edge_api_update', state: 'started', version: RUNNING_VERSION, hostname: os.hostname(),
        text: `Updating aiSystem on ${os.hostname()} from version ${RUNNING_VERSION}…` });
    let offset = 0;
    const flush = () => {
        let text = '';
        try {
            const fd = fs.openSync(log, 'r');
            const size = fs.fstatSync(fd).size;
            if (size > offset) {
                const buffer = Buffer.alloc(size - offset);
                fs.readSync(fd, buffer, 0, buffer.length, offset);
                offset = size;
                text = buffer.toString('utf8');
            }
            fs.closeSync(fd);
        } catch {}
        for (const line of stripAnsi(text).split('\n')) if (line.trim()) emit({ type: 'edge_api_update', state: 'output', text: line });
    };
    // If this service is restarted by the update, the stream ends here; GET /v1/version shows the result.
    const timer = setInterval(async () => {
        flush();
        const state = await updateState();
        if (state.running) return;
        clearInterval(timer);
        flush();
        const info = await versionInfo(false);
        const ok = state.exitCode === 0;
        emit({ type: 'edge_api_update', state: ok ? 'succeeded' : 'failed', exitCode: state.exitCode,
            version: info.installedVersion, restartPending: info.restartPending,
            text: ok ? `Updated to version ${info.installedVersion}.${info.restartPending ? ' It starts once the running chats finish.' : ''}`
                : `The update failed (exit ${state.exitCode}); see the lines above.${/local edits/.test(fs.readFileSync(log, 'utf8')) ? ' Send {"force": true} to stash the local edits and update.' : ''}` });
        if (!res.writableEnded) res.end();
    }, 1000);
    res.on('close', () => { /* the update goes on; the timer stops once it ends */ });
}

// ---------------------------------------------------------------------------
// CLI updates
//
// Claude Code only updates itself in interactive sessions and Codex and Pi never do, so the
// CLIs on a server that only runs them headless (our chats) fall behind. GET /v1/clis compares
// each installed CLI with the newest release on npm; scripts/update-clis.sh updates them the
// way each was installed. The service runs it by itself every 6 hours (config "cliAutoUpdate":
// false turns that off), CLI by CLI when it is idle, and POST /v1/clis/update runs it now.

const CLI_UPDATE_DIR = '/var/lib/aisystem/cli-update';
const CLI_CHECK_MS = 6 * 3600 * 1000;
const CLI_LATEST_MS = 3600 * 1000;
const cliLatestCache = new Map(); // package -> { at, version }
let cliUpdating = null; // { startedAt, clis, auto }
let cliLastUpdate = (() => { try { return JSON.parse(fs.readFileSync(path.join(CLI_UPDATE_DIR, 'last.json'), 'utf8')); } catch { return null; } })();

const parseCliVersion = text => /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/.exec(String(text))?.[1] || null;

async function npmLatest(pkg, fresh) {
    const hit = cliLatestCache.get(pkg);
    if (!fresh && hit && Date.now() - hit.at < CLI_LATEST_MS) return hit.version;
    const npm = findCli('npm', [PRIVATE_NODE_DIR, ...PROVIDERS.map(findAgentCli).filter(Boolean).map(p => path.dirname(p)), ...agentCliDirs()]);
    if (!npm) return hit?.version || null;
    const out = await run(npm, ['view', pkg, 'version'], 20000, { ...process.env, HOME, PATH: `${path.dirname(npm)}:${agentPath()}` });
    const version = out.ok ? parseCliVersion(out.stdout) : null;
    if (version) cliLatestCache.set(pkg, { at: Date.now(), version });
    return version || hit?.version || null;
}

async function cliInfo(name, fresh) {
    if (name === 'deepseek') {
        const bin = findAgentCli(name);
        const manifest = bin && await readText(path.join(DEEPSEEK_INSTALL, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'));
        return { installed: !!bin, path: bin, method: 'npm', version: manifest ? JSON.parse(manifest).version : null, updateAvailable: false };
    }
    const bin = findAgentCli(name);
    if (!bin) return { installed: false, path: null, method: null, version: null, latest: await npmLatest(CLI_PACKAGES[name], fresh), updateAvailable: false };
    const real = await fsp.realpath(bin).catch(() => bin);
    const method = real.includes(`/lib/node_modules/${CLI_PACKAGES[name]}/`) ? 'npm'
        : name === 'claude' && /\/\.local\/share\/claude\//.test(real) ? 'native' : 'other';
    const [out, latest] = await Promise.all([run(bin, ['--version'], 15000, cliEnv(bin)), npmLatest(CLI_PACKAGES[name], fresh)]);
    const version = parseCliVersion(out.stdout);
    return { installed: true, path: bin, method, version, latest,
        updateAvailable: Boolean(version && latest && compareVersions(latest, version) > 0 && method !== 'other') };
}

async function cliStatus(fresh) {
    const list = await Promise.all(PROVIDERS.map(name => cliInfo(name, fresh)));
    return {
        clis: Object.fromEntries(PROVIDERS.map((name, i) => [name, list[i]])),
        autoUpdate: config.cliAutoUpdate !== false,
        updating: cliUpdating,
        lastUpdate: cliLastUpdate,
    };
}

// Runs scripts/update-clis.sh for `clis`; each output line goes to emit(). Resolves to the result record.
function runCliUpdate(clis, emit, auto) {
    cliUpdating = { startedAt: new Date().toISOString(), clis, auto };
    const runId = crypto.randomUUID();
    const lines = [];
    return new Promise(resolve => {
        const child = spawn('bash', [path.join(SELF_DIR, 'scripts', 'update-clis.sh'), ...clis],
            { cwd: '/', env: { ...process.env, HOME, PATH: agentPath() }, stdio: ['ignore', 'pipe', 'pipe'] });
        runs.set(runId, { runId, provider: 'cli-update', cwd: '/', sessionId: null, startedAt: cliUpdating.startedAt, child, install: true });
        const timer = setTimeout(() => child.kill('SIGTERM'), 15 * 60 * 1000);
        const onLine = line => { const text = stripAnsi(line); if (!text.trim()) return; lines.push(text); emit(text); };
        readline.createInterface({ input: child.stdout }).on('line', onLine);
        readline.createInterface({ input: child.stderr }).on('line', onLine);
        child.on('error', error => onLine(error.message));
        child.on('close', async code => {
            clearTimeout(timer);
            runs.delete(runId);
            agentCliCache.clear();
            piModelsCache = null;
            const versions = Object.fromEntries(await Promise.all(clis.map(async n => [n, (await cliInfo(n, false)).version])));
            cliLastUpdate = { at: new Date().toISOString(), auto, clis, ok: code === 0, exitCode: code, versions, log: lines.slice(-40) };
            try {
                fs.mkdirSync(CLI_UPDATE_DIR, { recursive: true, mode: 0o700 });
                fs.writeFileSync(path.join(CLI_UPDATE_DIR, 'last.json'), JSON.stringify(cliLastUpdate));
            } catch {}
            cliUpdating = null;
            resolve(cliLastUpdate);
            maybeRestart();
        });
    });
}

const chatsRunning = () => [...runs.values()].some(r => !r.install && !r.login);

async function startCliUpdate(req, res) {
    const body = await readBody(req);
    if (body.clis !== undefined && !(Array.isArray(body.clis) && body.clis.length && body.clis.every(c => PROVIDERS.includes(c)))) {
        return sendJson(res, 400, { error: `clis must be a list of ${PROVIDERS.join(', ')}.` });
    }
    if (cliUpdating) return sendJson(res, 409, { error: 'The CLIs are already being updated.', updating: cliUpdating });
    const clis = (body.clis || PROVIDERS).filter(name => name !== 'deepseek' && findAgentCli(name));
    if (!clis.length) return sendJson(res, 400, { error: 'None of those CLIs is installed here.' });
    const runId = crypto.randomUUID();
    const emit = streamResponse(res, runId);
    emit({ type: 'edge_api_cliupdate', state: 'started', clis, hostname: os.hostname(),
        text: `Updating ${clis.map(n => CLI_NAMES[n]).join(', ')} on ${os.hostname()}…` });
    // A running chat keeps the CLI it started with; the next message uses the new one.
    const result = await runCliUpdate(clis, text => emit({ type: 'edge_api_cliupdate', state: 'output', text }), false);
    emit({ type: 'edge_api_cliupdate', state: result.ok ? 'succeeded' : 'failed', exitCode: result.exitCode, versions: result.versions,
        text: result.ok ? `Up to date: ${clis.map(n => `${CLI_NAMES[n]} ${result.versions[n] || '?'}`).join(', ')}.`
            : `The update did not finish (exit ${result.exitCode}); see the lines above.` });
    if (!res.writableEnded) res.end();
}

// Every 6 hours: update whatever is behind. A CLI is updated once none of its processes is running
// (a Claude chat does not hold back Codex); one that stays busy is updated anyway after an hour: a
// running process keeps the files it started with, and its next message uses the new version.
const CLI_BUSY_WAIT_MS = 3600 * 1000;
const cliBehindSince = new Map(); // name -> when the update was first held back by a running process

async function autoUpdateClis() {
    let next = CLI_CHECK_MS;
    try {
        if (config.cliAutoUpdate === false || cliUpdating) return;
        const behind = Object.entries((await cliStatus(true)).clis).filter(([, c]) => c.updateAvailable).map(([name]) => name);
        if (!behind.length) { cliBehindSince.clear(); return; }
        const busy = new Set([...(await cliProcesses()).map(p => p.provider), ...[...runs.values()].filter(r => !r.install && !r.login).map(r => r.provider)]);
        const now = Date.now();
        const ready = behind.filter(name => !busy.has(name) || now - (cliBehindSince.get(name) ?? now) >= CLI_BUSY_WAIT_MS);
        for (const name of behind) if (busy.has(name) && !cliBehindSince.has(name)) cliBehindSince.set(name, now);
        if (ready.length < behind.length) next = 10 * 60 * 1000; // look again for the busy ones
        if (!ready.length) return;
        console.log(`Updating CLIs: ${ready.join(', ')}`);
        const result = await runCliUpdate(ready, text => console.log(`cli-update: ${text}`), true);
        for (const name of ready) cliBehindSince.delete(name);
        console.log(`CLI update ${result.ok ? 'finished' : `failed (exit ${result.exitCode})`}: ${JSON.stringify(result.versions)}`);
    } catch (error) {
        console.error(`CLI auto-update: ${error.message}`);
    } finally {
        setTimeout(autoUpdateClis, next).unref();
    }
}

// ---------------------------------------------------------------------------
// Commands: POST /exec runs a shell command as root, like a terminal over SSH.
// Each command is its own transient systemd unit (aisystem-exec-<runId>), so it
// survives a restart of this service (a deploy script may restart anything) and is
// never cut off when the homepage goes away. Output (stdout and stderr together)
// goes to a log file that the response streams; GET /exec/<runId> reads it later.

const EXEC_DIR = '/var/lib/aisystem/exec';
const EXEC_KEEP = 100; // newest command folders kept
const EXEC_DEFAULT_SECONDS = 3600;

function validateExec(body) {
    if (typeof body.command !== 'string' || !body.command.trim()) return 'command is required.';
    if (body.command.length > 20000 || body.command.includes('\0')) return 'command must be text of at most 20000 characters.';
    if (body.cwd !== undefined && !(typeof body.cwd === 'string' && path.isAbsolute(body.cwd))) return 'cwd must be an absolute path.';
    if (body.timeoutSeconds !== undefined && !(Number.isInteger(body.timeoutSeconds) && body.timeoutSeconds >= 1 && body.timeoutSeconds <= MAX_RUN_SECONDS)) {
        return `timeoutSeconds must be a whole number from 1 to ${MAX_RUN_SECONDS}.`;
    }
    return null;
}

// The unit runs a fixed wrapper; the cwd and file paths are its arguments and the command is
// a file it runs, so nothing in the request is ever parsed as part of the systemd-run line.
function execUnitArgs(runId, dir, cwd, timeoutSeconds) {
    const wrapper = 'cd -- "$1" >>"$3" 2>&1 || { echo 200 >"$4"; exit 0; }; /bin/bash "$2" </dev/null >>"$3" 2>&1; echo $? >"$4"';
    return ['--quiet', `--unit=aisystem-exec-${runId}`, '--collect', '--setenv=HOME=/root', `--setenv=PATH=${agentPath()}`,
        `--property=RuntimeMaxSec=${timeoutSeconds}`, '/bin/bash', '-c', wrapper, 'aisystem-exec',
        cwd, path.join(dir, 'command.sh'), path.join(dir, 'log'), path.join(dir, 'exit')];
}

async function execState(runId) {
    const dir = path.join(EXEC_DIR, runId);
    const meta = JSON.parse(await readText(path.join(dir, 'meta.json')) || 'null');
    if (!meta) return null;
    const [active, exit] = await Promise.all([run('systemctl', ['is-active', `aisystem-exec-${runId}.service`]), readText(path.join(dir, 'exit'))]);
    const running = ['active', 'activating'].includes(active.stdout.trim());
    const exitCode = running || exit === null ? null : Number(exit.trim());
    // a unit that is gone without writing an exit code was stopped or hit its time limit
    return { ...meta, running, exitCode, state: running ? 'running' : exitCode === null ? 'killed' : 'exited' };
}

function pruneExecDirs() {
    try {
        const dirs = fs.readdirSync(EXEC_DIR).filter(d => UUID_RE.test(d))
            .map(d => ({ d, t: fs.statSync(path.join(EXEC_DIR, d)).mtimeMs })).sort((a, b) => b.t - a.t);
        for (const { d } of dirs.slice(EXEC_KEEP)) fs.rmSync(path.join(EXEC_DIR, d), { recursive: true, force: true });
    } catch {}
}

// Lines of the log after `offset`; a trailing partial line waits for the next read unless `final`.
function readLogLines(file, offset, final) {
    let text = '';
    try {
        const fd = fs.openSync(file, 'r');
        try {
            const size = fs.fstatSync(fd).size;
            if (size > offset) {
                const buffer = Buffer.alloc(size - offset);
                fs.readSync(fd, buffer, 0, buffer.length, offset);
                text = buffer.toString('utf8');
            }
        } finally { fs.closeSync(fd); }
    } catch { return { lines: [], offset }; }
    // only whole lines (ending in \n), so a multi-byte character is never split between two reads
    const chunk = final ? text : text.slice(0, text.lastIndexOf('\n') + 1);
    if (!chunk) return { lines: [], offset };
    const lines = chunk.split('\n');
    if (chunk.endsWith('\n')) lines.pop();
    // a progress bar rewrites its line with \r: keep what it shows last (split first: stripAnsi drops \r)
    return { lines: lines.map(l => stripAnsi(l.split('\r').filter(Boolean).at(-1) ?? '')), offset: offset + Buffer.byteLength(chunk) };
}

async function startExec(req, res) {
    const body = await readBody(req);
    const problem = validateExec(body);
    if (problem) return sendJson(res, 400, { error: problem });
    const cwd = body.cwd || config.defaultCwd;
    const stat = await fsp.stat(cwd).catch(() => null);
    if (!stat?.isDirectory()) return sendJson(res, 400, { error: `cwd ${cwd} is not a directory.` });
    const timeoutSeconds = body.timeoutSeconds ?? EXEC_DEFAULT_SECONDS;
    const runId = crypto.randomUUID();
    const dir = path.join(EXEC_DIR, runId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    pruneExecDirs();
    fs.writeFileSync(path.join(dir, 'command.sh'), `${body.command}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'log'), '', { mode: 0o600 });
    const meta = { runId, command: body.command, cwd, timeoutSeconds, startedAt: new Date().toISOString(), hostname: os.hostname() };
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta), { mode: 0o600 });
    const started = await run('systemd-run', execUnitArgs(runId, dir, cwd, timeoutSeconds));
    if (!started.ok) return sendJson(res, 500, { error: `Could not start the command: ${started.stderr.trim()}` });

    const emit = streamResponse(res, runId);
    emit({ type: 'edge_api_exec', state: 'started', runId, cwd, hostname: meta.hostname, timeoutSeconds });
    const log = path.join(dir, 'log');
    let offset = 0, open = true, busy = false;
    res.on('close', () => { open = false; }); // the command goes on; GET /exec/<runId> has its output
    const timer = setInterval(async () => {
        if (busy) return;
        busy = true;
        try {
            if (!open) return clearInterval(timer);
            const state = await execState(runId);
            const read = readLogLines(log, offset, !state.running);
            offset = read.offset;
            for (const text of read.lines) emit({ type: 'edge_api_exec', state: 'output', text });
            if (state.running) return;
            clearInterval(timer);
            emit({ type: 'edge_api_exec', state: state.state, runId, exitCode: state.exitCode,
                seconds: Math.round((Date.now() - Date.parse(meta.startedAt)) / 1000),
                ...(state.state === 'killed' && { text: `Stopped before it finished (time limit ${timeoutSeconds}s, or stopped).` }) });
            if (!res.writableEnded) res.end();
        } catch (error) { // never let a read error escape the timer (it would take the service down)
            clearInterval(timer);
            emit({ type: 'edge_api_exec', state: 'failed', runId, text: `Lost track of the command: ${error.message}. GET /v1/exec/${runId} shows its state.` });
            if (!res.writableEnded) res.end();
        } finally { busy = false; }
    }, 300);
}

async function stopExec(req, res) {
    const body = await readBody(req);
    if (!(typeof body.runId === 'string' && UUID_RE.test(body.runId))) return sendJson(res, 400, { error: 'runId must be a command runId.' });
    const state = await execState(body.runId);
    if (!state) return sendJson(res, 404, { error: 'No command with that runId.' });
    if (!state.running) return sendJson(res, 200, state);
    await run('systemctl', ['kill', '--signal=SIGTERM', `aisystem-exec-${body.runId}.service`]);
    setTimeout(() => { void run('systemctl', ['stop', `aisystem-exec-${body.runId}.service`]); }, 5000).unref();
    sendJson(res, 202, { stopping: body.runId });
}

let secret = null;

const normalizeIp = ip => String(ip || '').replace(/^::ffff:/, '');

// The socket is for nginx, which adds the secret header; the TCP port serves the allowed addresses only.
function authorized(req) {
    if (req.socket.localPort) return config.allow.map(normalizeIp).includes(normalizeIp(req.socket.remoteAddress));
    const given = String(req.headers['x-aisystem-secret'] || '');
    if (!secret || given.length !== secret.length) return false;
    return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(secret));
}

async function handle(req, res) {
    if (!authorized(req)) return sendJson(res, 403, { error: 'Forbidden.' });
    const url = new URL(req.url, 'http://server');
    const prefix = /^\/(?:_edge\/)?v1(?=\/|$)/.exec(url.pathname);
    if (!prefix) return sendJson(res, 404, { error: 'Not found.' });
    const route = url.pathname.slice(prefix[0].length) || '/';
    const provider = url.searchParams.get('provider') || 'claude';
    const cwd = url.searchParams.get('cwd') || null;
    if (!PROVIDERS.includes(provider) || (cwd && !path.isAbsolute(cwd))) {
        return sendJson(res, 400, { error: `provider must be one of ${PROVIDERS.join(', ')}, and cwd an absolute path.` });
    }
    if (req.method === 'GET' && route === '/report') return sendJson(res, 200, await report());
    if (req.method === 'GET' && route === '/usage') return sendJson(res, 200, await usage());
    if (req.method === 'GET' && route === '/models') return sendJson(res, 200, await models());
    if (req.method === 'GET' && route === '/processes') return sendJson(res, 200, { processes: await cliProcesses() });
    if (req.method === 'GET' && route === '/pm2/logs') {
        const id = url.searchParams.get('id');
        const name = url.searchParams.get('name');
        if ((id !== null && !/^\d{1,10}$/.test(id)) || (name !== null && (!name || name.length > 200))) {
            return sendJson(res, 400, { error: 'Invalid PM2 process.' });
        }
        const apps = await pm2ProcessList();
        if (!apps) return sendJson(res, 503, { error: 'PM2 is unavailable on this server.' });
        const selected = id !== null ? apps.filter(app => app.pm_id === Number(id))
            : name !== null ? apps.filter(app => app.name === name) : apps;
        if (!selected.length && (id !== null || name !== null)) return sendJson(res, 404, { error: 'PM2 process not found.' });
        return sendJson(res, 200, await pm2Logs(selected));
    }
    if (req.method === 'GET' && route === '/projects') return sendJson(res, 200, await projects());
    if (req.method === 'GET' && route === '/dirs') {
        const dir = url.searchParams.get('path') || '/';
        if (!path.isAbsolute(dir)) return sendJson(res, 400, { error: 'path must be absolute.' });
        const listing = await listDirs(dir);
        return listing ? sendJson(res, 200, listing) : sendJson(res, 404, { error: `${dir} is not a folder.` });
    }
    if (req.method === 'GET' && route === '/version') return sendJson(res, 200, await versionInfo(url.searchParams.get('check') === '1'));
    if (req.method === 'POST' && route === '/update') return startUpdate(req, res);
    if (req.method === 'GET' && route === '/update/log') {
        return sendJson(res, 200, { ...(await updateState()), log: (await readText(path.join(UPDATE_DIR, 'log')) || '').slice(-20000) });
    }
    if (req.method === 'GET' && route === '/auth') return sendJson(res, 200, await authStatus());
    if (req.method === 'POST' && route === '/auth') return setAuth(req, res);
    if (req.method === 'GET' && route === '/clis') return sendJson(res, 200, await cliStatus(url.searchParams.get('check') === '1'));
    if (req.method === 'POST' && route === '/clis/update') return startCliUpdate(req, res);
    if (req.method === 'POST' && route === '/chat') return chat(req, res);
    if (req.method === 'GET' && route === '/chat/attach') {
        const runId = url.searchParams.get('runId'), sessionId = url.searchParams.get('sessionId');
        if ((runId && !UUID_RE.test(runId)) || (sessionId && sessionId.length > 200) || (!runId && !sessionId)) {
            return sendJson(res, 400, { error: 'Give a runId or a sessionId.' });
        }
        return attachChat(res, runId, sessionId);
    }
    const attachment = /^\/chat\/attachments\/([0-9a-f-]{36})(\.[a-z0-9]{1,12})?$/.exec(route);
    if (req.method === 'PUT' && attachment && UUID_RE.test(attachment[1])) {
        if (req.headers['content-type'] !== 'application/octet-stream') return sendJson(res, 415, { error: 'Send a binary attachment.' });
        return storeChatAttachment(req, res, attachment[1] + (attachment[2] || ''));
    }
    if (['GET', 'HEAD'].includes(req.method) && route === '/chat/deepseek-screenshot') {
        const id = url.searchParams.get('sessionId');
        if (UUID_RE.test(id ?? '') && await sendScreenshot(req, res, path.join(DEEPSEEK_HOME, 'screenshots', id), url.searchParams.get('path'))) return;
        return sendJson(res, 404, { error: 'Screenshot unavailable.' });
    }
    if (req.method === 'POST' && route === '/chat/stop') return stop(req, res);
    if (req.method === 'POST' && route === '/chat/approve') return approve(req, res);
    if (req.method === 'POST' && route === '/chat/question') return answerDeepSeekQuestion(req, res);
    if (req.method === 'POST' && route === '/chat/goal/pause') {
        const body = await readBody(req);
        const record = runs.get(body.runId);
        if (record?.provider !== 'deepseek' || !record.child.connected) return sendJson(res, 404, { error: 'There is no running DeepSeek goal.' });
        record.child.send({ type: 'goal-pause' }, () => {});
        return sendJson(res, 202, { state: 'pausing' });
    }
    if (req.method === 'POST' && route === '/chat/mode') return setApprovalMode(req, res);
    if (req.method === 'POST' && route === '/exec') return startExec(req, res);
    if (req.method === 'POST' && route === '/exec/stop') return stopExec(req, res);
    if (req.method === 'GET' && route === '/exec') { // recent commands, newest first
        const ids = fs.existsSync(EXEC_DIR) ? fs.readdirSync(EXEC_DIR).filter(d => UUID_RE.test(d)) : [];
        const list = (await Promise.all(ids.map(execState))).filter(Boolean).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
        return sendJson(res, 200, { commands: list.slice(0, 50) });
    }
    const exec = /^\/exec\/([0-9a-f-]{36})$/i.exec(route);
    if (req.method === 'GET' && exec && UUID_RE.test(exec[1])) {
        const state = await execState(exec[1]);
        if (!state) return sendJson(res, 404, { error: 'No command with that runId.' });
        const log = await readText(path.join(EXEC_DIR, exec[1], 'log')) || '';
        return sendJson(res, 200, { ...state, log: stripAnsi(log.slice(-200000)), truncated: log.length > 200000 });
    }
    if (req.method === 'GET' && route === '/sessions') {
        const [sessions, processes] = await Promise.all([
            provider === 'claude' ? listClaudeSessions(cwd) : provider === 'pi' ? listPiSessions(cwd).then(l => l.map(({ file, ...s }) => s)) : provider === 'deepseek' ? listDeepSeekSessions(cwd) : listCodexSessions(cwd),
            cliProcesses(),
        ]);
        for (const session of sessions) {
            session.processes = processes.filter(p => p.sessionId === session.id).map(p => ({ pid: p.pid, source: p.source, status: p.status }));
        }
        return sendJson(res, 200, { provider, cwd, sessions });
    }
    const one = /^\/sessions\/([0-9a-f-]{36})$/i.exec(route);
    if (req.method === 'GET' && one && UUID_RE.test(one[1])) {
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 500, 1), 5000);
        const messages = await sessionMessages(provider, one[1], limit);
        if (!messages) return sendJson(res, 404, { error: 'Session not found.' });
        return sendJson(res, 200, { provider, id: one[1], running: [...runs.values()].some(r => r.sessionId === one[1]), messages });
    }
    sendJson(res, 404, { error: 'Not found.' });
}

// install.sh asks for a restart after an update; it waits for running chats.
function maybeRestart() {
    if (runs.size === 0 && fs.existsSync(RESTART_FLAG)) {
        fs.rmSync(RESTART_FLAG, { force: true });
        console.log('Restarting for an updated aiSystem API.');
        process.exit(0);
    }
}

function main() {
    loadConfig();
    secret = fs.readFileSync(SECRET_FILE, 'utf8').trim();
    if (secret.length < 32) throw new Error(`${SECRET_FILE} must hold at least 32 characters.`);
    const onRequest = (req, res) => {
        handle(req, res).catch(error => {
            if (res.headersSent) return res.end();
            sendJson(res, error.status || 500, { error: error.message });
        });
    };
    const servers = [];

    fs.mkdirSync(path.dirname(SOCKET), { recursive: true });
    // install.sh compares this with the checkout to know whether a restart is due.
    fs.writeFileSync(path.join(path.dirname(SOCKET), 'running.sha256'),
        crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex') + '\n');
    fs.writeFileSync(path.join(path.dirname(SOCKET), 'running.version'), `${RUNNING_VERSION || ''}\n`);
    // Moved from /opt/AiMonitoring (before 1.9.4): the old folder can go now that this runs from the new one.
    if (SELF_DIR === '/opt/RunMyServers-Agent' && fs.existsSync('/opt/AiMonitoring/server-api.js')) {
        spawn('bash', [path.join(SELF_DIR, 'install.sh'), 'remove-old-folder'], { stdio: 'ignore', detached: true }).unref();
    }
    fs.rmSync(SOCKET, { force: true });
    const local = http.createServer(onRequest);
    local.requestTimeout = 0;
    local.listen(SOCKET, () => {
        // A local nginx (www-data) may connect; nobody else but root.
        const group = Number(process.env.AISYSTEM_SOCKET_GID || 33);
        fs.chownSync(SOCKET, 0, group);
        fs.chmodSync(SOCKET, 0o660);
        console.log(`aiSystem API listening on ${SOCKET}`);
    });
    servers.push(local);
    servers.push(startApprovalServer());

    if (config.port) {
        const remote = https.createServer({ cert: fs.readFileSync(config.tlsCert), key: fs.readFileSync(config.tlsKey) }, onRequest);
        remote.requestTimeout = 0;
        remote.headersTimeout = 30000;
        remote.listen(config.port, config.bind, () => {
            console.log(`aiSystem API listening on https://${config.bind}:${config.port} for ${config.allow.join(', ')}`);
        });
        servers.push(remote);
    }

    setInterval(maybeRestart, 5000).unref();
    setTimeout(autoUpdateClis, 10 * 60 * 1000).unref(); // first check 10 minutes after a start
    for (const signal of ['SIGTERM', 'SIGINT']) {
        process.on(signal, () => {
            for (const r of runs.values()) r.child.kill('SIGTERM');
            for (const server of servers) server.close();
            process.exit(0);
        });
    }
}

if (require.main === module) main();
module.exports = { createRunBuffer, parseStubStatus, parseCacheZones, parseDiskStats, parseNetDev, parseProcStat, chatCommand, validateChat, claudeProjectDir, sessionIdFromEvent, parseClaudeUsage, parseCodexRateLimits,
    claudeSessionInfo, codexSessionInfo, parsePs, mergeReport, normalizeIp, listDirs, pm2Logs,
    loginHints, isLoginCode, validateAuthBody, stripAnsi, agentCliDirs, findAgentCli, compareVersions,
    validateExec, execUnitArgs, readLogLines, parseUnitState, serviceChecks, parseUnitList, familyState,
    piSessionInfo, parsePiModels, parseCliVersion, piKeysFromHeader, describeToolCall, claudeSessionFiles, descendants };
