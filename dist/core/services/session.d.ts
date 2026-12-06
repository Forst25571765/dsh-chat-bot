import type { ChatMessage, MessageContext } from '../contracts.js';
import type { ServiceDependencies } from './context.js';
export declare class SessionService {
    private readonly options;
    constructor(options: ServiceDependencies);
    workspace(message: ChatMessage, args: string): string;
    startNew(message: ChatMessage, requestId: string, signal: AbortSignal, context?: MessageContext): Promise<string>;
}
