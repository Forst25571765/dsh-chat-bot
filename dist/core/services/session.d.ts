import type { ChatMessage, MessageContext, ReplyContent } from '../contracts.js';
import type { ServiceDependencies } from './context.js';
export declare class SessionService {
    private readonly options;
    constructor(options: ServiceDependencies);
    workspace(message: ChatMessage, args: string): string;
    private selectedWorkspace;
    renameWorkspace(message: ChatMessage, title: string, signal: AbortSignal): Promise<ReplyContent>;
    workspaceSummary(message: ChatMessage, signal: AbortSignal): Promise<ReplyContent>;
    startNew(message: ChatMessage, requestId: string, signal: AbortSignal, context?: MessageContext): Promise<string>;
}
