import { BotError } from '../errors.js';
import { taskRef } from './task-ref.js';
export const inputUnavailableText = '当前聊天无法提交补充回答，本次补充请求已结束。';
export class InteractionService {
    options;
    constructor(options) {
        this.options = options;
    }
    target(message, interactionId) {
        const { auth, store, router } = this.options;
        auth.require(message, 'interaction.answer');
        const interaction = store.getInteraction(interactionId);
        const task = interaction && store.getTask(interaction.taskId);
        if (!interaction || !task || !auth.owns(task, message, router.keyFor(message))) {
            throw new BotError('INTERACTION_MISMATCH', '交互不存在或不属于你在当前聊天中的任务。');
        }
        return { task, interaction };
    }
    async answer(message, requestId, interactionId, answer, signal, address, pinnedTaskId) {
        const { task, interaction } = this.target(message, interactionId);
        if (pinnedTaskId && task.requestId !== pinnedTaskId)
            throw new BotError('INTERACTION_MISMATCH', '控制请求原先定位到其他任务。');
        if (address)
            this.options.store.saveTask({ ...task, replyAddress: address });
        await this.options.gateway.respondToInteraction(taskRef(task), { ...answer, interactionId: interaction.id, requestId }, signal);
        return this.options.commandAllowed?.(message, 'task.status') === false ? '回答已提交。'
            : `回答已提交，可用 ${this.options.commandLink('task.status')} 查询后续状态。`;
    }
}
