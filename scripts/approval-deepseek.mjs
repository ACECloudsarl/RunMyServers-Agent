import { writeFileSync } from 'node:fs';
import { ask } from './approval-pi.js';

export const name = 'runmyservers-approvals';
export const inject = ['tools', 'planMode'];
const PLAN_TOOLS = new Set(['read', 'read_image', 'ls', 'glob', 'grep', 'find', 'todo_write', 'ask_user_question', 'exit_plan_mode']);

export function apply(ctx) {
    ctx.on('tools/pre-execute', async (call, next) => {
        if (call.agent && ctx.planMode.get(call.agent).active && !PLAN_TOOLS.has(call.name)) {
            return { kind: 'deny', reason: 'Finish plan review before running commands or making changes.' };
        }
        const reply = await ask({ tool: call.name, input: call.arguments, cwd: process.env.AISYSTEM_DEEPSEEK_CWD }, call.signal);
        return reply.allow ? next() : { kind: 'deny', reason: reply.reason };
    });
    // The parent will refuse to send a prompt unless this required hook loaded.
    writeFileSync(process.env.AISYSTEM_DEEPSEEK_READY, '', { flag: 'wx', mode: 0o600 });
}
