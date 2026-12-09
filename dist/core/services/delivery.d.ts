import type { ChatMessage, ReplyFormatContext, TrackedReply } from '../contracts.js';
import type { TaskOutcome } from '../ports/backend.js';
import type { OutboxRecord, TaskRecord } from '../ports/repositories.js';
import type { ServiceDependencies } from './context.js';
import { FileService } from './files.js';
import type { CommandRegistry } from '../commands/registry.js';
export declare class DeliveryService {
    private readonly options;
    private readonly files;
    private readonly commands;
    constructor(options: ServiceDependencies, files: FileService, commands: Pick<CommandRegistry, 'get'>);
    private authorizationFor;
    private filesFor;
    format(text: string, sessionId: string, message: ChatMessage, kind?: ReplyFormatContext['kind']): string;
    formatResult(task: TaskRecord, outcome: Exclude<TaskOutcome, {
        state: 'waiting';
    }>): string;
    enqueue(task: TaskRecord, outcome: TaskOutcome): OutboxRecord[];
    canSend(item: OutboxRecord, recovering: boolean, signal?: AbortSignal): Promise<boolean>;
    packet(item: OutboxRecord): TrackedReply | undefined;
}
