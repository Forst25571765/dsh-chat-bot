import type { ChatMessage, ReplyAddress, ReplyReceipt } from '../contracts.js';
import type { OutboxRecord } from '../ports/repositories.js';
import type { ServiceDependencies } from './context.js';
export declare class AnswerDetails {
    private readonly options;
    constructor(options: ServiceDependencies);
    reader(message: ChatMessage): import("../contracts.js").AnswerReader | undefined;
    remember(item: OutboxRecord, receipt?: ReplyReceipt | void): void;
    expand(message: ChatMessage, address: ReplyAddress | undefined, signal: AbortSignal): Promise<OutboxRecord>;
}
