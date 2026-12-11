import { BotError } from './errors.js';
const plainText = { format: text => text };
const key = (platform, accountId) => JSON.stringify([platform, accountId]);
/** 一个逻辑 Bot 的渠道目录；恢复依据原账号分派，不选择“最新在线渠道”。 */
export class ChannelRegistry {
    entries = new Map();
    online = new Set();
    constructor(bindings) {
        for (const binding of bindings) {
            const id = key(binding.platform, binding.accountId);
            if (!binding.platform || !binding.accountId || this.entries.has(id)
                || !Array.isArray(binding.authorization.allowedUserIds) || !Array.isArray(binding.authorization.allowedGroupIds)
                || binding.authorization.platform !== binding.platform || binding.authorization.accountId !== binding.accountId
                || (binding.adapter.identity && (binding.adapter.identity.platform !== binding.platform || binding.adapter.identity.accountId !== binding.accountId))) {
                throw new BotError('CHANNEL_CONFIG', '渠道账号重复或与适配器、授权配置不一致。');
            }
            this.entries.set(id, binding);
        }
    }
    bindings() { return [...this.entries.values()]; }
    policies() { return this.bindings().map(binding => binding.authorization); }
    ready(platform, accountId) { this.online.add(key(platform, accountId)); }
    disconnected(platform, accountId) { this.online.delete(key(platform, accountId)); }
    entry(message) { return this.entries.get(key(message.platform, message.botId)); }
    policy(message) { return this.entry(message)?.adapter.replyPolicy ?? plainText; }
    available(message) { return this.online.has(key(message.platform, message.botId)); }
    recoverable(message) { return Boolean(this.entry(message)?.adapter.restore); }
    canSendFiles(message) { return Boolean(this.entry(message)?.adapter.sendFiles); }
    async sendFiles(address, files, signal) {
        const entry = this.entry(address);
        if (!entry || !this.available(address) || !entry.adapter.sendFiles)
            throw new BotError('FILE_OUTPUT_UNAVAILABLE', '原渠道账号尚未接入文件发送。');
        await entry.adapter.sendFiles(address, files, signal);
    }
    restore(address) {
        return async (text) => {
            const entry = this.entry(address);
            if (!entry || !this.available(address) || !entry.adapter.restore)
                throw new BotError('REPLY_UNAVAILABLE', '原渠道账号尚未就绪或不支持回复恢复。');
            return entry.adapter.restore(address)(text);
        };
    }
    async listen() { throw new BotError('CHANNEL_REGISTRY', '请分别监听已注册的渠道实例。'); }
}
