import type { ChannelAdapter, Delivery, ReplyAddress } from '../../core/contracts.js';
import { type Log } from '../../core/ports/logging.js';
import type { QqClient } from './types.js';
export declare class QqAdapter implements ChannelAdapter {
    private readonly botId;
    private readonly client;
    private readonly log;
    private readonly logIdentities;
    readonly replyPolicy: import("../../core/contracts.js").ReplyPolicy;
    get identity(): {
        platform: string;
        accountId: string;
    };
    constructor(botId: string, client: QqClient, log: Log, logIdentities?: boolean, replyPolicy?: import("../../core/contracts.js").ReplyPolicy);
    private send;
    restore(address: ReplyAddress): Delivery['reply'];
    listen(receive: (delivery: Delivery) => Promise<void>, signal: AbortSignal, ready?: () => void): Promise<void>;
    private toDelivery;
}
