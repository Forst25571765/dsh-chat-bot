import { type MessageHandler, type BotRunOptions } from '../core/bot.js';
import { type QqConfig } from '../channels/qq/index.js';
import type { Log } from '../core/ports/logging.js';
import type { LegacyBotConfig } from '../core/config.js';
import { type DshBotHost } from '../runtime/create-bot.js';
export { readQqConfig } from '../channels/qq/config.js';
export { startDshBot, createBot } from '../runtime/create-bot.js';
export declare function startQq(config: QqConfig, signal: AbortSignal, log: Log, handler?: MessageHandler, options?: BotRunOptions & {
    logIdentities?: boolean;
}): Promise<void>;
/** 兼容旧 QQ 启动调用，核心和存储由统一运行时创建。 */
export declare function startDshQq(qq: QqConfig, config: LegacyBotConfig, host: DshBotHost, signal: AbortSignal, log: Log): Promise<void>;
