import type { ChatMessage, TrackedReply } from '../contracts.js';
import type { TaskOutcome } from '../ports/backend.js';
import type { OutboxRecord, TaskRecord } from '../ports/repositories.js';
import type { ServiceDependencies } from './context.js';
import type { FileService } from './files.js';
export declare class DeliveryService {
    private readonly options;
    private readonly files;
    constructor(options: ServiceDependencies, files: FileService);
    format(text: string, sessionId: string, message: ChatMessage): string;
    enqueue(task: TaskRecord, outcome: TaskOutcome): OutboxRecord[];
    canSend(item: OutboxRecord, recovering: boolean, signal?: AbortSignal): Promise<boolean>;
    packet(item: OutboxRecord): TrackedReply | undefined;
}
