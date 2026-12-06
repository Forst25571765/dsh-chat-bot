import { BotError } from '../errors.js';
import { taskRef } from './task-ref.js';
export class SessionService {
    options;
    constructor(options) {
        this.options = options;
    }
    workspace(message, args) {
        const { auth, router } = this.options;
        auth.require(message, 'workspace.select');
        if (!args) {
            const choices = router.availableWorkspaces();
            const current = router.currentWorkspace(message);
            const title = choices.find(item => item.id === current)?.title ?? '工作区已失效';
            return ['当前工作区：' + title, '可用工作区：', ...choices.map(item => item.title + ' (' + item.id + ')'),
                '切换：' + this.options.commandLink('workspace.select', 'use 工作区名或ID')].join('\n');
        }
        const name = /^use\s+(.+)$/u.exec(args)?.[1]?.trim();
        if (!name)
            throw new BotError('USAGE', '请提供 use 和工作区名或 ID。');
        return '已切换到工作区：' + router.selectWorkspace(message, name) + '。';
    }
    async startNew(message, requestId, signal, context) {
        const { auth, config, router, store, gateway } = this.options;
        const actor = auth.require(message, 'session.reset');
        const mode = auth.policy(message)?.groupSessionMode ?? config.groupSessionMode;
        if (message.chatType === 'group' && mode === 'shared' && !router.routeFor(message).memberId && !actor.administrator) {
            throw new BotError('ADMIN_REQUIRED', '共享群会话仅允许管理员开启新会话。');
        }
        if (context?.routeBusy || store.hasPendingReplies(router.keyFor(message))) {
            throw new BotError('SESSION_BUSY', '当前聊天有运行、排队或待发送的消息，请稍后再开启新会话。');
        }
        await router.reset(message, requestId, signal, async (session) => {
            for (const task of store.pendingTasksForSession(session.sessionId)) {
                const snapshot = await gateway.getTask(taskRef(task), signal);
                if (['queued', 'running', 'waiting'].includes(snapshot.state)) {
                    throw new BotError('SESSION_BUSY', '当前会话仍有任务，请完成或停止后再开启新会话。');
                }
            }
            if (await gateway.isSessionBusy(session, signal))
                throw new BotError('SESSION_BUSY', '当前会话仍有任务，请完成或停止后再开启新会话。');
        });
        return '已切换到新会话。下一条普通消息会创建新的 DSH Session，旧会话历史保留。';
    }
}
