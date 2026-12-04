import { BotError } from '../core/errors.js';
export function registerInteractionCommands(registry) {
    registry.register({ id: 'interaction.input', name: 'input', usage: '交互ID 回答内容', description: '回答',
        permissions: ['interaction.answer'], execution: 'control', async execute(context) {
            const answer = context.args.match(/^(\S+)\s+([\s\S]+)$/);
            if (!answer)
                throw new BotError('USAGE', '请提供交互 ID 和回答内容。');
            const { task } = context.services.interactions.target(context.message, answer[1]);
            context.pinTask(task.requestId);
            return context.services.interactions.answer(context.message, context.requestId, answer[1], { kind: 'input', text: answer[2] }, context.signal, context.context?.replyAddress, context.pinnedTaskId);
        } });
}
