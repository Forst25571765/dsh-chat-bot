import { BotError } from './errors.js';
export const basicPermissions = Object.freeze(['help.read', 'chat.submit', 'session.reset', 'task.read', 'task.stop',
    'interaction.answer', 'memory.read', 'memory.write', 'memory.delete']);
const ordinaryPermissions = new Set(['chat.submit', 'session.reset', 'task.read', 'memory.read', 'file.read', 'file.write']);
/** 来源账号与业务操作分开校验；管理员身份只来自渠道配置。 */
export class AuthorizationService {
    botId;
    policies;
    constructor(botId, policies) {
        this.botId = botId;
        this.policies = policies;
    }
    isAdministrator(message) {
        const policy = this.policy(message);
        if (!policy)
            return false;
        return message.senderId === policy.ownerUserId || (policy.adminUserIds?.includes(message.senderId) ?? false);
    }
    modeFor(message) { return this.isAdministrator(message) ? 'operator' : 'restricted'; }
    requireAdministrator(message) {
        const actor = this.authorize(message);
        if (!actor.administrator)
            throw new BotError('ADMIN_REQUIRED', '系统命令仅限 Bot 管理员；普通用户可对话或使用新会话命令。');
        return actor;
    }
    identities() { return this.policies().map(policy => ({ platform: policy.platform, accountId: policy.accountId })); }
    policy(message) {
        return this.policies().find(policy => policy.platform === message.platform && policy.accountId === message.botId);
    }
    authorize(message, source) {
        if (source && (source.platform !== message.platform || source.accountId !== message.botId)) {
            throw new BotError('CHANNEL_MISMATCH', '消息来源与注册渠道账号不一致。');
        }
        const policy = this.policy(message);
        const administrator = this.isAdministrator(message);
        if (!message.senderId || !message.chatId || !message.messageId || !policy || policy.enabled === false || (!policy.publicChat && !administrator && !policy.allowedUserIds.includes(message.senderId))
            || (message.chatType === 'group' && !policy.allowedGroupIds.includes(message.chatId))) {
            throw new BotError('ACCESS_DENIED', '当前账号或群聊尚未获准使用此机器人。');
        }
        return { principal: { botId: this.botId, platform: message.platform, accountId: message.botId, senderId: message.senderId },
            message, administrator };
    }
    require(message, permission, source) {
        const actor = this.authorize(message, source);
        const granted = this.policy(message).permissions ?? (actor.administrator
            ? [...basicPermissions, 'file.read', 'file.write', 'file.send', 'file.delete'] : [...ordinaryPermissions]);
        if (!actor.administrator && !ordinaryPermissions.has(permission))
            throw new BotError('ADMIN_REQUIRED', '该操作仅限 Bot 管理员。');
        if (!granted.includes(permission))
            throw new BotError('PERMISSION_DENIED', '当前账号没有执行该操作的权限。');
        return actor;
    }
    allowed(message, permissions = []) {
        try {
            this.authorize(message);
            for (const permission of permissions)
                this.require(message, permission);
            return true;
        }
        catch {
            return false;
        }
    }
    owns(task, message, routeKey) {
        return task.routeKey === routeKey && task.message.platform === message.platform && task.message.botId === message.botId
            && task.message.chatType === message.chatType && task.message.chatId === message.chatId
            && task.message.senderId === message.senderId;
    }
}
