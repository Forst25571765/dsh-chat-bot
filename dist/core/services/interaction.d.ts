import type { ChatMessage, ReplyAddress } from '../contracts.js';
import type { ServiceDependencies } from './context.js';
export declare class InteractionService {
    private readonly options;
    constructor(options: ServiceDependencies);
    target(message: ChatMessage, interactionId: string): {
        task: import("../index.js").TaskRecord;
        interaction: import("../index.js").InteractionRecord;
    };
    answer(message: ChatMessage, requestId: string, interactionId: string, answer: {
        kind: 'approval';
        approved: boolean;
    } | {
        kind: 'input';
        text: string;
    }, signal: AbortSignal, address?: ReplyAddress, pinnedTaskId?: string): Promise<string>;
}
