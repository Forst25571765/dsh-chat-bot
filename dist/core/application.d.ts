import type { ChannelAdapter, ChatMessage, MessageHandler } from './contracts.js';
import type { CommandRegistry } from './commands/registry.js';
import type { CommandContext } from './commands/types.js';
import type { ServiceDependencies } from './services/context.js';
import { DeliveryService } from './services/delivery.js';
import { RecoveryService } from './services/recovery.js';
export interface BotApplicationOptions extends Omit<ServiceDependencies, 'commandLink'> {
    readonly commands: CommandRegistry<CommandContext>;
}
/** 业务入口仅协调核心服务，平台规则和具体宿主由接口注入。 */
export declare class BotApplication {
    readonly options: BotApplicationOptions;
    readonly handler: MessageHandler;
    readonly services: CommandContext['services'];
    readonly delivery: DeliveryService;
    readonly recovery: RecoveryService;
    private readonly controls;
    private readonly attachmentIntake;
    private readonly historyChoices;
    constructor(options: BotApplicationOptions);
    commandAllowed(message: ChatMessage, id: string): boolean;
    private createServices;
    isControlMessage(message: ChatMessage, hasIncomingFiles?: boolean): boolean;
    isAttachmentDiscussion(message: ChatMessage, hasIncomingFiles?: boolean): boolean;
    private parseMessage;
    private attachmentReference;
    private rememberAttachment;
    private admitTask;
    private handle;
    private executeCommand;
    recoverOnce(channel: ChannelAdapter, signal: AbortSignal): Promise<void>;
    startRecovery(channel: ChannelAdapter, signal: AbortSignal): Promise<void>;
}
