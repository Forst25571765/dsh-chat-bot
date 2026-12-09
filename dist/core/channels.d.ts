import type { ChannelAdapter, ChatMessage, ReplyAddress, ReplyPolicy } from './contracts.js';
import type { ChannelBinding, ReplyPolicyProvider } from './ports/channel.js';
import type { FileTransfer } from './ports/files.js';
/** 一个逻辑 Bot 的渠道目录；恢复依据原账号分派，不选择“最新在线渠道”。 */
export declare class ChannelRegistry implements ReplyPolicyProvider, ChannelAdapter {
    private readonly entries;
    private readonly online;
    constructor(bindings: readonly ChannelBinding[]);
    bindings(): readonly ChannelBinding[];
    policies(): import("./contracts.js").ChannelAccessPolicy[];
    ready(platform: string, accountId: string): void;
    disconnected(platform: string, accountId: string): void;
    private entry;
    policy(message: Pick<ChatMessage, 'platform' | 'botId'>): ReplyPolicy;
    available(message: Pick<ChatMessage, 'platform' | 'botId'>): boolean;
    recoverable(message: Pick<ChatMessage, 'platform' | 'botId'>): boolean;
    canSendFiles(message: Pick<ChatMessage, 'platform' | 'botId'>): boolean;
    sendFiles(address: ReplyAddress, files: readonly FileTransfer[], signal: AbortSignal): Promise<void>;
    restore(address: ReplyAddress): (text: string) => Promise<void | import("./contracts.js").ReplyReceipt>;
    listen(): Promise<void>;
}
