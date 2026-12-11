import type { ChatMessage } from '../core/contracts.js';
export type { SessionBinding, TaskRecord, InputQuestion, InteractionRecord, CommandRecord, OutboxRecord } from '../core/ports/repositories.js';
import type { BotRepository, SessionHistoryRepository, SessionBinding, TaskRecord, InteractionRecord, CommandRecord, OutboxRecord, EventRecord, MemoryItem, ReplyContextRecord } from '../core/ports/repositories.js';
export interface AttachmentUse {
    readonly active: boolean;
    readonly finishedAt?: number;
}
/** 一个数据库由一个 Bot 实例持有；SQLite 事务保护创建意图与请求记录。 */
export declare class BotStore implements BotRepository {
    private readonly db;
    private readonly owner;
    private closed;
    constructor(path: string);
    getBinding(key: string): SessionBinding | undefined;
    bindingForSession(sessionId: string): SessionBinding | undefined;
    readonly sessionHistory: SessionHistoryRepository;
    saveBinding(binding: SessionBinding): void;
    transaction<T>(operation: () => T): T;
    private archiveBinding;
    resetBinding(key: string, requestId: string): void;
    bindingHistory(key: string): SessionBinding[];
    getTask(requestId: string): TaskRecord | undefined;
    saveTask(record: TaskRecord): void;
    pendingTasksForSession(sessionId: string): TaskRecord[];
    tasksForRoute(key: string, recent?: {
        senderId: string;
        limit: number;
    }): TaskRecord[];
    attachmentTasksFor(message: ChatMessage): TaskRecord[];
    recoverableTasks(): TaskRecord[];
    attachmentUses(fileId?: string): ReadonlyMap<string, AttachmentUse>;
    getInteraction(id: string): InteractionRecord | undefined;
    saveInteraction(value: InteractionRecord): void;
    interactionsForTask(taskId: string): InteractionRecord[];
    getCommand(id: string): CommandRecord | undefined;
    saveCommand(command: CommandRecord): void;
    interruptedCommands(): CommandRecord[];
    enqueueOutbox(value: OutboxRecord): OutboxRecord;
    getOutbox(id: string): OutboxRecord | undefined;
    private saveOutbox;
    outboxWithState(state: OutboxRecord['state'], afterId?: string): OutboxRecord[];
    hasPendingReplies(key: string): boolean;
    setOutboxState(id: string, state: OutboxRecord['state']): void;
    claimOutbox(id: string): boolean;
    getWorkspaceSelection(key: string): string | undefined;
    setWorkspaceSelection(key: string, workspaceId: string, clearSessions?: readonly string[]): void;
    getEvent(id: string): EventRecord | undefined;
    admitEvent(value: EventRecord): EventRecord;
    getMemory(id: string): MemoryItem | undefined;
    memoriesForScopes(scopes: readonly string[]): MemoryItem[];
    putMemory(item: MemoryItem): MemoryItem;
    deleteMemory(id: string): void;
    putReplyContext(value: ReplyContextRecord): void;
    getReplyContext(id: string): ReplyContextRecord | undefined;
    bindBotIdentity(botId: string, channels: readonly {
        platform: string;
        accountId: string;
    }[]): void;
    close(): void;
}
