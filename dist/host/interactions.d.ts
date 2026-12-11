import type { InteractionRepository, InteractionRecord, TaskRecord } from '../core/ports/repositories.js';
import type { DshInteractionResponse } from './dsh-gateway.js';
import { type HostWorkspaceController } from './dsh-host-gateway.js';
import type { HostScopedTools } from './access.js';
import type { TextToolRegistry } from './tool-registry.js';
export interface HostAgent {
    readonly id: string;
    readonly session: {
        readonly id: string;
    };
    readonly status: string;
    readonly ctx?: {
        get?(name: string): unknown;
        readonly tools?: HostScopedTools;
        readonly userQuestions?: HostQuestionWaiter;
    };
    cancel(cause: {
        kind: 'user';
    }, options: {
        keepInbox: true;
    }): void;
}
interface HostQuestionWaiter {
    attachWait(agent: HostAgent, callId: string, signal: AbortSignal): AsyncIterable<unknown>;
}
export interface HostControlContext {
    get?(name: string): unknown;
    emit?(name: string, ...args: unknown[]): unknown;
    waterfall?(name: string, ...args: unknown[]): Promise<unknown>;
    readonly workspaceController?: HostWorkspaceController;
    readonly tools?: Pick<HostScopedTools, 'guard'> & Partial<TextToolRegistry>;
    readonly agents: {
        get(id: string): HostAgent | undefined;
        turnBoundaryOf(session: HostAgent['session']): {
            readonly openTurnStartSeq: number | null;
            readonly lastTurn: number;
        };
    };
    on(name: string, listener: (...args: unknown[]) => unknown, options?: {
        prepend: boolean;
    }): () => unknown;
}
/** 只接管本插件当前回合的请求，其他宿主会话继续交给原应答者。 */
export declare class HostInteractions {
    private readonly ctx;
    private readonly store;
    private readonly lifetime;
    private readonly timeoutMs;
    private readonly canInteract;
    private readonly canAnswer;
    private readonly pending;
    private readonly watchers;
    private readonly disposers;
    constructor(ctx: HostControlContext, store: InteractionRepository, lifetime: AbortSignal, timeoutMs?: number, canInteract?: (task: TaskRecord) => boolean, canAnswer?: (task: TaskRecord) => boolean);
    private taskFor;
    confirmWorkspaceEdit(agent: HostAgent, prompt: string, signal: AbortSignal): Promise<boolean>;
    private capture;
    private unavailableInput;
    pendingFor(taskId: string): InteractionRecord[];
    waitForPending(taskId: string, signal: AbortSignal): Promise<void>;
    respond(taskId: string, response: DshInteractionResponse, signal: AbortSignal): void;
    close(): void;
}
export {};
