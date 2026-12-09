import { createHash, randomUUID } from 'node:crypto';
import { KeyedQueue } from './queue.js';
/** 会话策略的唯一执行位置：私聊按聊天绑定，群聊按配置共享或按成员隔离。 */
export function routeFor(message, policy) {
    const mode = policy.channels?.find(value => value.platform === message.platform && value.accountId === message.botId)?.groupSessionMode ?? policy.groupSessionMode;
    return {
        workspaceId: policy.workspaceId,
        platform: message.platform,
        botId: message.botId,
        chatType: message.chatType,
        chatId: message.chatId,
        threadId: message.threadId ?? '',
        ...(message.chatType === 'group' && mode === 'per-user'
            ? { memberId: message.senderId } : {}),
    };
}
export function routeKey(route) {
    return JSON.stringify([
        route.workspaceId, route.platform, route.botId, route.chatType,
        route.chatId, route.threadId ?? '', route.memberId ? 'per-user' : 'shared', route.memberId ?? '',
        ...(route.executionMode === 'restricted' ? ['restricted'] : []),
        ...(route.attachmentReading ? ['attachment-read'] : []),
        ...(route.attachmentMessageId === undefined ? [] : [route.attachmentMessageId]),
    ]);
}
/** 与工作区、策略无关的稳定投递身份。旧 qq- 前缀保留兼容，摘要始终包含真实平台和账号。 */
export function requestIdFor(message) {
    return 'qq-' + createHash('sha256').update(JSON.stringify([
        message.platform, message.botId, message.chatType, message.chatId,
        message.threadId ?? '', message.messageId,
    ])).digest('hex');
}
export class SessionRouter {
    policy;
    store;
    gateway;
    creationQueue = new KeyedQueue();
    modeFor;
    constructor(policy, store, gateway) {
        this.policy = policy;
        this.store = store;
        this.gateway = gateway;
    }
    setModeResolver(resolve) { this.modeFor = resolve; }
    routeFor(message) {
        if (this.gateway.fileSupport?.readOnDemand) {
            if (message.attachments?.length)
                return this.discussionRoute(message, message.messageId);
            if (message.replyToMessageId) {
                const original = this.quotedEvent(message);
                if (!original || (original.kind === 'task' && original.message.attachments?.length)) {
                    return this.discussionRoute(message, message.replyToMessageId);
                }
            }
        }
        return this.routeForScope(message, false);
    }
    quotedEvent(message) {
        if (!message.replyToMessageId)
            return;
        return this.store.getEvent?.(requestIdFor({ ...message, messageId: message.replyToMessageId }));
    }
    discussionRoute(message, attachmentMessageId) {
        return { workspaceId: this.policy.workspaceId, platform: message.platform, botId: message.botId,
            chatType: message.chatType, chatId: message.chatId, threadId: message.threadId,
            attachmentReading: true, attachmentMessageId };
    }
    routeForScope(message, attachmentReading) {
        const route = routeFor(message, this.policy);
        const restricted = this.modeFor?.(message) === 'restricted';
        return { ...route, ...(restricted ? { executionMode: 'restricted' } : {}),
            ...(attachmentReading ? { attachmentReading: true } : {}),
            ...((restricted || attachmentReading) && message.chatType === 'group' ? { memberId: message.senderId } : {}) };
    }
    keyFor(message) { return routeKey(this.routeFor(message)); }
    taskKeysFor(message) {
        return [routeKey(this.routeForScope(message, false)), routeKey(this.routeForScope(message, true))];
    }
    taskKeyFor(message, session) {
        const anchor = session.route.attachmentMessageId;
        return routeKey(anchor === undefined ? this.routeForScope(message, Boolean(session.route.attachmentReading))
            : this.discussionRoute(message, anchor));
    }
    getOrCreate(message, signal) {
        const route = this.routeFor(message);
        const key = routeKey(route);
        return this.creationQueue.run(key, async () => {
            signal.throwIfAborted();
            let binding = this.store.getBinding(key);
            if (binding?.state === 'ready')
                return binding.session;
            if (!binding || binding.state === 'reset') {
                binding = {
                    key, state: 'creating',
                    generation: binding?.generation ?? 1,
                    session: { route, sessionId: 'bot-session-' + randomUUID(), presetId: this.policy.presetId },
                };
                // 先记录期望 ID，进程在宿主创建后退出也能核对同一创建意图。
                this.store.saveBinding(binding);
            }
            const session = await this.gateway.createSession({
                route: binding.session.route, sessionId: binding.session.sessionId, presetId: binding.session.presetId,
            }, signal);
            this.store.saveBinding({ key, state: 'ready', session, generation: binding.generation ?? 1 });
            signal.throwIfAborted();
            return session;
        });
    }
    async reset(message, requestId, signal, assertIdle) {
        const key = this.keyFor(message);
        await this.creationQueue.run(key, async () => {
            signal.throwIfAborted();
            const binding = this.store.getBinding(key);
            if (binding?.state === 'ready')
                await assertIdle(binding.session);
            signal.throwIfAborted();
            this.store.resetBinding(key, requestId);
        });
    }
}
