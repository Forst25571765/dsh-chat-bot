import type { BotConfig, LegacyBotConfig } from '../core/config.js';
import type { ChannelAccessPolicy } from '../core/contracts.js';
export interface ChannelDeployment extends ChannelAccessPolicy {
    readonly secretEnv?: string;
    readonly baseURL?: string;
    readonly tokenRef?: string;
    readonly replyTtlMs?: number;
}
export declare function ids(value: string | undefined): string[];
export declare function readCoreBotConfig(env: NodeJS.ProcessEnv): BotConfig;
export declare function readDshBotConfig(env: NodeJS.ProcessEnv): LegacyBotConfig;
export declare function readDeployment(env: NodeJS.ProcessEnv): {
    config: BotConfig;
    channels: readonly ChannelDeployment[];
} | undefined;
