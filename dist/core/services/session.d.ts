import type { ChatMessage, MessageContext, ReplyContent } from '../contracts.js';
import type { ServiceDependencies } from './context.js';
import type { BackendSession } from '../ports/backend.js';
export declare function assertSessionIdle({ gateway, store }: ServiceDependencies, session: BackendSession, signal: AbortSignal, allowMissing?: boolean): Promise<void>;
export declare class SessionService {
    private readonly options;
    constructor(options: ServiceDependencies);
    workspace(message: ChatMessage, args: string): string;
    private selectedWorkspace;
    renameWorkspace(message: ChatMessage, title: string, signal: AbortSignal): Promise<ReplyContent>;
    workspaceSummary(message: ChatMessage, signal: AbortSignal): Promise<ReplyContent>;
    startNew(message: ChatMessage, requestId: string, signal: AbortSignal, context?: MessageContext): Promise<string>;
}
