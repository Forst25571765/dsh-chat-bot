import type { ChannelAdapter, Delivery, ReplyAddress, ReplyPolicy } from '../../core/contracts.js';
import type { ReplyContextRepository } from '../../core/ports/repositories.js';
import { type Log } from '../../core/ports/logging.js';
import type { WeixinClient, WeixinConfig } from './types.js';
export interface WeixinAdapterOptions {
    readonly contexts?: ReplyContextRepository;
    readonly recoveryTtlMs?: number;
    readonly log?: Log;
}
export declare class WeixinAdapter implements ChannelAdapter {
    private readonly config;
    private readonly client;
    private readonly options;
    readonly identity: {
        platform: string;
        accountId: string;
    };
    readonly replyPolicy: ReplyPolicy;
    readonly restore?: (address: ReplyAddress) => (text: string) => Promise<void>;
    private signal;
    constructor(config: WeixinConfig, client: WeixinClient, options?: WeixinAdapterOptions);
    listen(receive: (delivery: Delivery) => Promise<void>, signal: AbortSignal, ready?: () => void): Promise<void>;
    private delivery;
}
export declare function createWeixinAdapter(config: WeixinConfig, client: WeixinClient, options?: WeixinAdapterOptions): WeixinAdapter;
