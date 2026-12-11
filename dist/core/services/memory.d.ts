import type { ChatMessage } from '../contracts.js';
import type { ReferenceFact } from '../ports/backend.js';
import type { MemoryItem } from '../ports/repositories.js';
import type { ServiceDependencies } from './context.js';
export type MemoryTarget = 'personal' | 'chat' | `shared:${string}`;
/** 先确定允许的受众空间，再检索；个人记忆不自动进入群聊。 */
export declare class MemoryService {
    private readonly options;
    constructor(options: ServiceDependencies);
    private enabled;
    private scope;
    private scopes;
    list(message: ChatMessage): MemoryItem[];
    remember(message: ChatMessage, requestId: string, text: string, target?: MemoryTarget): MemoryItem;
    forget(message: ChatMessage, id: string): void;
    references(message: ChatMessage, workspaceId?: string): readonly ReferenceFact[];
}
