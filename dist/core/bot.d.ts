import type { ChannelAdapter, ChannelIdentity, MessageHandler, BotRunOptions } from './contracts.js';
export * from './contracts.js';
/** 一个逻辑 Bot 的全部渠道共享去重和队列。 */
export declare class BotRuntime {
    private readonly handler;
    private readonly options;
    private readonly recent;
    private readonly active;
    private readonly queue;
    constructor(handler: MessageHandler, options?: BotRunOptions);
    listen(channel: ChannelAdapter, signal: AbortSignal, source?: ChannelIdentity, ready?: (() => void) | undefined): Promise<void>;
}
/** 原单渠道入口保持兼容；多渠道复用同一个 BotRuntime。 */
export declare function runBot(channel: ChannelAdapter, handler: MessageHandler, signal: AbortSignal, options?: BotRunOptions): Promise<void>;
