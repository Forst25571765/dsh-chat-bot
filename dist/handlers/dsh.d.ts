import { BotApplication } from '../core/application.js';
import type { BotApplicationOptions } from '../core/application.js';
import type { LegacyBotConfig } from '../core/config.js';
import type { ChatMessage, MessageHandler } from '../core/contracts.js';
interface Options extends Omit<BotApplicationOptions, 'auth' | 'replies' | 'commands' | 'config'> {
    readonly botId: string;
    readonly config: LegacyBotConfig;
    readonly commands?: BotApplicationOptions['commands'];
}
/** 旧 QQ 处理器兼容门面；平台无关的应用位于 core/application。 */
export declare class DshConversation extends BotApplication {
    constructor(options: Options);
}
export declare function isControlMessage(message: ChatMessage): boolean;
export declare function createDshHandler(options: Options): MessageHandler;
export {};
