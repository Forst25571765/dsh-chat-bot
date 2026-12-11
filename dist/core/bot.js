import { KeyedQueue } from './queue.js';
import { BotError } from './errors.js';
export * from './contracts.js';
/** 一个逻辑 Bot 的全部渠道共享去重和队列。 */
export class BotRuntime {
    handler;
    options;
    recent = new Set();
    active = new Set();
    queue = new KeyedQueue();
    constructor(handler, options = {}) {
        this.handler = handler;
        this.options = options;
    }
    async listen(channel, signal, source, ready = this.options.ready) {
        if (signal.aborted)
            return;
        await channel.listen(async ({ message, reply, replyAddress, incomingFiles, incomingFilesFromQuote }) => {
            if (source && (source.platform !== message.platform || source.accountId !== message.botId)) {
                throw new BotError('CHANNEL_MISMATCH', '消息来源与注册渠道账号不一致。');
            }
            if (signal.aborted)
                return;
            const key = JSON.stringify([
                message.platform, message.botId, message.chatType, message.chatId,
                message.threadId ?? '', message.messageId
            ]);
            if (this.active.has(key) || this.recent.has(key))
                return;
            this.active.add(key);
            try {
                const hasIncomingFiles = Boolean(incomingFiles?.length);
                const queueKey = this.options.queueKey?.(message, hasIncomingFiles);
                const routeBusy = queueKey !== undefined && this.queue.has(queueKey);
                const handleDelivery = async () => {
                    if (signal.aborted)
                        return;
                    const result = await this.handler(message, signal, { replyAddress, routeBusy, source, incomingFiles, incomingFilesFromQuote });
                    const text = typeof result === 'string' ? result : result?.text;
                    if (signal.aborted || (!text?.trim() && !(typeof result === 'object' && result?.files?.length)))
                        return;
                    const tracked = typeof result === 'object' ? result : undefined;
                    if (tracked && await tracked.sending(signal) === false)
                        return;
                    if (signal.aborted) {
                        await tracked?.uncertain();
                        return;
                    }
                    try {
                        if (tracked?.files?.length && (!channel.sendFiles || !tracked.replyAddress || !tracked.fileTransfers)) {
                            throw new BotError('FILE_OUTPUT_UNAVAILABLE', '当前渠道或回复尚未接入文件发送。');
                        }
                        const files = tracked?.files?.length ? await tracked.fileTransfers(signal) : [];
                        const send = tracked?.replyAddress && channel.restore ? channel.restore(tracked.replyAddress) : reply;
                        const receipt = text?.trim() ? await send(text) : undefined;
                        if (files.length)
                            await channel.sendFiles(tracked.replyAddress, files, signal);
                        await tracked?.sent(receipt);
                    }
                    catch (error) {
                        await tracked?.uncertain();
                        throw error;
                    }
                };
                if (queueKey !== undefined && !this.options.bypassQueue?.(message, hasIncomingFiles))
                    await this.queue.run(queueKey, handleDelivery);
                else
                    await handleDelivery();
            }
            finally {
                // 发送超时也可能已经送达，重投同一事件时避免再次回信。
                this.active.delete(key);
                this.recent.add(key);
                if (this.recent.size > 512)
                    this.recent.delete(this.recent.values().next().value);
            }
        }, signal, ready);
    }
}
/** 原单渠道入口保持兼容；多渠道复用同一个 BotRuntime。 */
export function runBot(channel, handler, signal, options = {}) {
    return new BotRuntime(handler, options).listen(channel, signal);
}
