import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { ask } from './approval-pi.js';

export const name = 'runmyservers-approvals';
export const inject = ['tools', 'planMode', 'systemPrompt'];
const PLAN_TOOLS = new Set(['read', 'read_image', 'ls', 'glob', 'grep', 'find', 'get_goal', 'todo_write', 'ask_user_question', 'exit_plan_mode', 'enter_plan_mode']);

export async function apply(ctx) {
    const resolve = createRequire(`${process.env.AISYSTEM_DEEPSEEK_INSTALL}/package.json`).resolve;
    const { defineTool } = await import(pathToFileURL(resolve('@deepseek-ai/dsh-tools')));
    ctx.tools.register(defineTool({
        name: 'enter_plan_mode',
        host: 'independent',
        description: 'Start read-only planning when the user requests a plan or when substantial implementation choices should be reviewed before making changes. Call this by itself. Use exit_plan_mode to show the completed plan and ask for approval.',
        parameters: {},
        output: {
            schema: { type: 'string' },
            render: (_args, result) => [{ type: 'text', text: result }],
        },
        async execute(_args, { agent }) {
            if (!agent) throw new Error('enter_plan_mode requires a chat session.');
            ctx.planMode.set(agent, true);
            return 'Plan mode selected. Explore with read-only tools, then call exit_plan_mode to request review.';
        },
    }));
    ctx.systemPrompt.context({
        name: 'runmyservers:screenshots',
        order: ctx.systemPrompt.getContextOrder('WORKING_DIRECTORY') + 1,
        required: true,
        interpolate: false,
        text: `To show a generated screenshot in RunMyServers chat, save a PNG, JPEG or WebP under ${process.env.AISYSTEM_DEEPSEEK_SCREENSHOTS}. Use a simple filename such as dashboard.png. Embed it with ![Description](<absolute path to the saved screenshot>) in your answer, or use present with the saved path.`,
    });
    ctx.on('tools/pre-execute', async (call, next) => {
        const plan = call.agent && ctx.planMode.get(call.agent);
        if ((plan?.active || plan?.pending) && !PLAN_TOOLS.has(call.name)) {
            return { kind: 'deny', reason: 'Finish plan review before running commands or making changes.' };
        }
        const reply = await ask({ tool: call.name, input: call.arguments, cwd: process.env.AISYSTEM_DEEPSEEK_CWD }, call.signal);
        return reply.allow ? next() : { kind: 'deny', reason: reply.reason };
    });
    // The parent will refuse to send a prompt unless this required hook loaded.
    writeFileSync(process.env.AISYSTEM_DEEPSEEK_READY, '', { flag: 'wx', mode: 0o600 });
}
