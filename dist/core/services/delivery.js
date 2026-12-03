import { taskLabel } from './task-ref.js';
import { BotError } from '../errors.js';
import { errorLabel } from '../ports/logging.js';
export class DeliveryService {
    options;
    files;
    constructor(options, files) {
        this.options = options;
        this.files = files;
    }
    format(text, sessionId, message) {
        return this.options.replies.policy(message).format(text, sessionId);
    }
    enqueue(task, outcome) {
        const { store } = this.options;
        task = store.getTask(task.requestId) ?? task;
        const base = { routeKey: task.routeKey, taskId: task.requestId, message: task.message, address: task.replyAddress, state: 'ready', permissions: ['task.read'] };
        if (outcome.state === 'waiting') {
            const interactions = outcome.interactions ?? (outcome.interaction ? [outcome.interaction] : []);
            if (interactions.length)
                return interactions.map(interaction => {
                    const instruction = interaction.kind === 'approval'
                        ? `同意：${this.options.commandLink('interaction.approve', interaction.interactionId)}\n拒绝：${this.options.commandLink('interaction.deny', interaction.interactionId)}`
                        : `回答：${this.options.commandLink('interaction.input', interaction.interactionId + ' 回答内容')}\n多个问题请用 JSON 对象按问题 ID 回答。`;
                    return store.enqueueOutbox({
                        ...base, id: `${task.requestId}:interaction:${interaction.interactionId}`, interactionId: interaction.interactionId,
                        kind: 'interaction', text: `任务 ${taskLabel(task)} 等待回答。\n${Array.from(interaction.prompt).slice(0, 1000).join('')}\n\n${instruction}`,
                    });
                });
            return [store.enqueueOutbox({ ...base, id: task.requestId + ':external-wait', kind: 'notice',
                    text: '任务正在等待交互，请到 DSH 界面处理。' })];
        }
        let text = outcome.state === 'completed' ? outcome.text : outcome.state === 'cancelled'
            ? '该任务已停止。' : outcome.error.message;
        const active = store.getBinding(task.routeKey);
        if (active?.state === 'reset' || (active && active.session.sessionId !== task.session.sessionId)) {
            text = `任务 ${taskLabel(task)}（原会话）的结果：\n` + text;
        }
        const files = outcome.state === 'completed' ? outcome.files : undefined;
        const item = store.enqueueOutbox({ ...base, files, id: task.requestId + ':result', kind: 'result', text: this.format(text, task.session.sessionId, task.message) });
        if (files?.length && !this.options.replies.canSendFiles?.(task.message)) {
            if (item.state === 'ready')
                store.setOutboxState(item.id, 'blocked');
            return [store.enqueueOutbox({ ...base, id: task.requestId + ':file-notice', kind: 'notice',
                    text: '任务已生成文件，但当前渠道尚未接入文件发送，请在 DSH 中查看。文件结果不会被记为已发送。' })];
        }
        return [item];
    }
    async canSend(item, recovering, signal = new AbortController().signal) {
        const { store, router, replies } = this.options;
        if (!this.options.auth.allowed(item.message, item.permissions ?? (item.kind === 'command' ? ['help.read'] : ['task.read'])) || item.routeKey !== router.keyFor(item.message)) {
            store.setOutboxState(item.id, 'blocked');
            return false;
        }
        if (item.interactionId) {
            const interaction = store.getInteraction(item.interactionId);
            if (interaction?.state !== 'pending' || interaction.expiresAt <= Date.now()) {
                store.setOutboxState(item.id, 'expired');
                return false;
            }
        }
        if (item.files?.length) {
            if (!item.address || !replies.canSendFiles?.(item.message)) {
                store.setOutboxState(item.id, 'blocked');
                return false;
            }
            try {
                await this.files.outputs(item.message, item.files, item.taskId ?? item.id, signal);
            }
            catch (error) {
                if (signal.aborted)
                    return false;
                if (error instanceof BotError)
                    store.setOutboxState(item.id, error.code === 'FILE_EXPIRED' ? 'expired' : 'blocked');
                else
                    this.options.log.warn('文件信息暂不可用：' + errorLabel(error));
                return false;
            }
            if (!this.options.auth.allowed(item.message, item.permissions ?? ['task.read'])) {
                store.setOutboxState(item.id, 'blocked');
                return false;
            }
        }
        const address = item.address;
        if (!address) {
            if (recovering) {
                store.setOutboxState(item.id, 'blocked');
                return false;
            }
            return true;
        }
        if (address.platform !== item.message.platform || address.botId !== item.message.botId
            || address.chatType !== item.message.chatType || address.chatId !== item.message.chatId || !address.messageId) {
            store.setOutboxState(item.id, 'blocked');
            return false;
        }
        const age = Date.now() - address.receivedAt;
        const ttl = replies.policy(item.message).ttlMs;
        if (!Number.isFinite(age) || age < 0 || (ttl !== undefined && age >= ttl)
            || (address.expiresAt !== undefined && (!Number.isFinite(address.expiresAt) || Date.now() >= address.expiresAt))) {
            store.setOutboxState(item.id, 'expired');
            return false;
        }
        if (recovering && replies.recoverable?.(item.message) === false) {
            store.setOutboxState(item.id, 'blocked');
            return false;
        }
        if (replies.available?.(item.message) === false)
            return false;
        return true;
    }
    packet(item) {
        const { store } = this.options;
        if (store.getOutbox(item.id)?.state !== 'ready')
            return;
        return {
            text: item.text,
            files: item.files,
            replyAddress: item.address,
            fileTransfers: signal => this.files.outputs(item.message, item.files ?? [], item.taskId ?? item.id, signal),
            sending: async (signal) => await this.canSend(item, false, signal) && store.claimOutbox(item.id),
            sent: () => store.setOutboxState(item.id, 'sent'),
            uncertain: () => { if (store.getOutbox(item.id)?.state === 'sending')
                store.setOutboxState(item.id, 'unknown'); },
        };
    }
}
