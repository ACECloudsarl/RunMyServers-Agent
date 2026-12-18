// Run one message through DeepSeek's SDK and normalize the events for the shared chat UI.
import { createRequire } from 'node:module';
import { access, mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { text } from 'node:stream/consumers';
import screenshotsOutput from './deepseek-screenshots.js';

const [installation, home, id, model, effort, mode, interactive] = process.argv.slice(2);
const resolve = createRequire(`${installation}/package.json`).resolve;
const { DeepSeekHarness } = await import(pathToFileURL(resolve('@deepseek-ai/dsh-sdk-client')));
const cwd = process.cwd();
const outputDirectory = path.join(home, 'screenshots', id);
const outputPrefix = `sandbox:/runmyservers/${id}/`;
const emit = (event) => process.stdout.write(JSON.stringify(event) + '\n');
const content = (blocks) => Array.isArray(blocks) ? blocks.filter(block => block.type === 'text').map(block => ({ type: 'text', text: block.text })) : [];
const types = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

async function promptInput(message, screenshots) {
    if (!screenshots.length) return message;
    const blocks = [{ type: 'text', text: message }];
    for (const { path, name } of screenshots) {
        const mimeType = types[name.split('.').at(-1).toLowerCase()];
        if (!mimeType) continue;
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const stat = await file.stat();
            if (!stat.isFile() || stat.size > 20 * 1024 * 1024) throw new Error('Invalid screenshot attachment.');
            blocks.push({ type: 'image', data: (await file.readFile()).toString('base64'), mimeType, name });
        } finally { await file.close(); }
    }
    return blocks;
}

function askUser(request, { signal }) {
    if (!process.connected || interactive !== 'interactive' || signal.aborted) return Promise.resolve({ cancelled: true });
    return new Promise(resolve => {
        function done(result) {
            process.off('message', answer);
            signal.removeEventListener('abort', cancel);
            resolve(result);
        }
        function cancel() {
            if (process.connected) process.send({ type: 'question-cancelled', id: request.requestId });
            done({ cancelled: true });
        }
        function answer(event) {
            if (event.type === 'question-answer' && event.id === request.requestId) done(event.result);
        }
        process.on('message', answer);
        signal.addEventListener('abort', cancel, { once: true });
        process.send({ type: 'question', id: request.requestId, questions: request.questions });
    });
}

let shownText = '';
const children = new Map();
const presented = new Set();
const responses = [];
function assistantText(text) {
    const normalized = text.replaceAll(outputDirectory + '/', outputPrefix);
    responses.push(normalized);
    return normalized;
}

function onNotification({ method, params }) {
    if (method === 'subagent.started' || method === 'subagent.finished') {
        if (!children.has(params.childSessionId)) children.set(params.childSessionId, children.size + 1);
        emit({ type: 'edge_api_progress', kind: 'subagent', label: `Subagent ${children.get(params.childSessionId)}`, id: params.childSessionId, status: method.endsWith('started') ? 'running' : params.status === 'ok' ? 'finished' : 'failed' });
        return;
    }
    if (method !== 'session.event' || params.sessionId !== id) return;
    const { type, data } = params.event;
    if (type === 'assistant/message') {
        const blocks = content(data.message.content).map(block => ({ ...block, text: assistantText(block.text) }));
        shownText = blocks.map(block => block.text).join('');
        const usage = data.usage && { input: data.usage.inputTokens, output: data.usage.outputTokens, cacheRead: data.usage.cacheReadTokens, cacheWrite: data.usage.cacheWriteTokens };
        emit({ type: 'message_end', message: { role: 'assistant', content: blocks, usage } });
    } else if (type === 'tool/call') {
        let input;
        try { input = JSON.parse(data.arguments); } catch { input = { arguments: data.arguments }; }
        emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'toolCall', id: data.callId, name: data.name, arguments: input }] } });
    } else if (type === 'tool/result') {
        emit({ type: 'tool_execution_end', toolCallId: data.message.toolCallId, isError: data.message.isError, result: { content: content(data.message.content) } });
    } else if (type === 'deliverables/presented') {
        for (const file of data.files) {
            if (!file.path.startsWith(outputDirectory + '/')) continue;
            const name = file.path.slice(outputDirectory.length + 1);
            if (screenshotsOutput.screenshotType(name)) presented.add(name);
        }
    } else if (type === 'todo/write') {
        emit({ type: 'edge_api_progress', kind: 'todos', todos: data.todos });
    } else if (type.startsWith('goal/')) {
        const { objective, phase, maxGoalRounds } = data.goal ?? {};
        emit({ type: 'edge_api_progress', kind: 'goal', event: data.operation ?? type.slice(5), objective: data.operation === 'clear' ? null : objective, phase: data.operation === 'clear' ? null : phase, roundsStarted: data.roundsStarted, maxGoalRounds });
    }
}

let harness, setup;
try {
    const { message, screenshots } = JSON.parse(await text(process.stdin));
    // Read only screenshots assigned by the authenticated attachment handler.
    const input = await promptInput(message, model === 'deepseek-flash' ? screenshots : []);
    await mkdir(home, { recursive: true, mode: 0o700 });
    await mkdir(outputDirectory, { recursive: true, mode: 0o700 });
    setup = await mkdtemp(path.join(home, '.approval-'));
    const ready = path.join(setup, 'ready');
    const env = { ...process.env, AISYSTEM_DEEPSEEK_READY: ready, AISYSTEM_DEEPSEEK_INSTALL: installation,
        AISYSTEM_DEEPSEEK_SCREENSHOTS: outputDirectory, DSH_TELEMETRY_MODE: 'DISABLED', DSH_PERMISSION_MODE: 'danger-full-access' };
    harness = new DeepSeekHarness({ dshHome: home, cwd, processCwd: home, provider: 'deepseek-official', model,
        reasoningEffort: effort || undefined, env, onUserQuestion: askUser,
        patches: [fileURLToPath(new URL('./deepseek.cordis.yml', import.meta.url))] });
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void harness.close(); });
    await harness.start();
    await access(ready).catch(() => { throw new Error('DeepSeek Harness could not load the RunMyServers approval hook.'); });
    const session = mode === 'resume' ? await harness.resumeSession(id) : harness.session(id);
    if (mode !== 'resume') await session.getWorkingDirectory();
    let pausing = false;
    function control(event) {
        if (event.type !== 'goal-pause' || pausing) return;
        pausing = true;
        void session.run('/goal pause').catch(error => emit({ type: 'error', message: error.message }))
            .finally(() => { pausing = false; });
    }
    if (process.connected) process.on('message', control);
    emit({ type: 'session', id, cwd, model });
    const subscription = harness.client.subscribeSessionTree(id);
    const observe = (async () => {
        for (;;) {
            let notification;
            try { notification = await subscription.next(); } catch { return; }
            onNotification(notification);
        }
    })();
    let result;
    try {
        result = await session.run(input);
        await harness.client.request('session/wait', { sessionId: id });
    } finally {
        for (let pending = subscription.tryNext(); pending; pending = subscription.tryNext()) onNotification(pending);
        subscription.close();
        process.off('message', control);
        await observe;
    }
    emit({ type: 'agent_settled' });
    if (result.finalResponse && (!shownText || result.finishReason === 'error')) {
        if (result.finishReason === 'error') emit({ type: 'error', message: result.finalResponse });
        else emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: assistantText(result.finalResponse) }] } });
    }
    const previews = [];
    for (const name of presented) {
        const href = outputPrefix + encodeURIComponent(name);
        if (!responses.some(text => text.includes(href) || text.includes(outputPrefix + name))) previews.push(`![${name}](${href})`);
    }
    if (previews.length) emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: previews.join('\n\n') }] } });
    if (result.finishReason === 'error') process.exitCode = 1;
} catch (error) {
    emit({ type: 'error', message: String(error.message).replaceAll(process.env.DEEPSEEK_API_KEY || '\0', '[key]').slice(0, 1000) });
    process.exitCode = 1;
} finally {
    try { await harness?.close(); } finally { if (setup) await rm(setup, { recursive: true, force: true }); }
    if (process.connected) process.disconnect();
}
