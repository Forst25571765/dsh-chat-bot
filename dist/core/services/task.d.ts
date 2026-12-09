import type { ChatMessage, MessageContext, ReplyAddress, ReplyContent, TrackedReply } from '../contracts.js';
import type { TaskRecord } from '../ports/repositories.js';
import type { ServiceDependencies } from './context.js';
import type { DeliveryService } from './delivery.js';
import type { MemoryService } from './memory.js';
import type { FileService } from './files.js';
export declare class TaskService {
    private readonly options;
    private readonly delivery;
    private readonly memory;
    private readonly files;
    private readonly submissions;
    constructor(options: ServiceDependencies, delivery: DeliveryService, memory: MemoryService, files: FileService);
    private owned;
    lookup(message: ChatMessage, id?: string, pinnedTaskId?: string): TaskRecord;
    lookupForStop(message: ChatMessage, id?: string, pinnedTaskId?: string): TaskRecord;
    private find;
    private snapshot;
    private description;
    status(message: ChatMessage, task: TaskRecord, signal: AbortSignal): Promise<string>;
    stop(message: ChatMessage, task: TaskRecord, signal: AbortSignal, address?: ReplyAddress): Promise<string>;
    result(message: ChatMessage, task: TaskRecord, signal: AbortSignal): Promise<string | ReplyContent>;
    execute(message: ChatMessage, signal: AbortSignal, context?: MessageContext, inputText?: string): Promise<string | TrackedReply | undefined>;
}
