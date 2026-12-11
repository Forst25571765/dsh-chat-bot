import type { ChatMessage, ReplyAddress } from '../contracts.js';
import type { ServiceDependencies } from './context.js';
export declare const inputUnavailableText = "\u5F53\u524D\u804A\u5929\u65E0\u6CD5\u63D0\u4EA4\u8865\u5145\u56DE\u7B54\uFF0C\u672C\u6B21\u8865\u5145\u8BF7\u6C42\u5DF2\u7ED3\u675F\u3002";
export declare class InteractionService {
    private readonly options;
    constructor(options: ServiceDependencies);
    workspaceEditReply(message: ChatMessage): string | undefined;
    private previewSent;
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
