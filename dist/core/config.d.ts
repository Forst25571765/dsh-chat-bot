import type { ChannelAccessPolicy } from './contracts.js';
import type { SessionPolicy } from './session-router.js';
import type { FilePolicy } from './ports/files.js';
import type { CommandAccess } from './commands/registry.js';
export interface MemoryGrant {
    readonly spaceId: string;
    readonly platform: string;
    readonly accountId: string;
    readonly chatType: 'direct' | 'group';
    readonly chatId: string;
    readonly userIds?: readonly string[];
    readonly read?: boolean;
    readonly write?: boolean;
}
export interface HistoryGrant {
    readonly platform: string;
    readonly accountId: string;
    readonly userId: string;
    readonly resume?: boolean;
}
export interface BotConfig extends SessionPolicy {
    readonly id?: string;
    readonly dataDir: string;
    readonly timeoutMs: number;
    readonly interactionTimeoutMs?: number;
    readonly recoveryIntervalMs?: number;
    readonly replyTtlMs?: number;
    readonly channels?: readonly ChannelAccessPolicy[];
    readonly commandPrefixes?: readonly string[];
    readonly commands?: {
        readonly disabled?: readonly string[];
        readonly names?: Readonly<Record<string, string>>;
        readonly aliases?: Readonly<Record<string, readonly string[]>>;
        readonly access?: Readonly<Record<string, CommandAccess>>;
    };
    readonly files?: FilePolicy;
    readonly history?: {
        readonly timeZone?: string;
        readonly grants?: readonly HistoryGrant[];
    };
    readonly memory?: {
        readonly enabled?: boolean;
        readonly maxItems?: number;
        readonly maxReferenceBytes?: number;
        readonly grants?: readonly MemoryGrant[];
    };
}
/** 旧部署配置由装配层转成分渠道策略。 */
export interface LegacyBotConfig extends BotConfig {
    readonly ownerUserId?: string;
    readonly allowedUserIds: readonly string[];
    readonly allowedGroupIds: readonly string[];
    readonly adminUserIds?: readonly string[];
}
