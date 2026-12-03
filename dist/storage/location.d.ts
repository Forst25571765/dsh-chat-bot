import type { ChannelIdentity } from '../core/contracts.js';
/** 先关联原 QQ 数据文件；新增渠道不会改变同一逻辑 Bot 的数据库位置。 */
export declare function resolveBotStorePath(directory: string, botId: string, channels: readonly ChannelIdentity[]): string;
