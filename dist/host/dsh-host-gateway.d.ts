import type { BackendRepository } from '../core/ports/repositories.js';
import type { DshCreateSessionRequest, DshGateway, DshInteractionResponse, DshSession, DshSubmitTaskRequest, DshTaskOutcome, DshTaskRef, DshTaskSnapshot } from './dsh-gateway.js';
import type { HostAgent, HostControlContext, HostInteractions } from './interactions.js';
import { type DshFileBridge, type DshPromptPart } from './dsh-files.js';
import type { HostAccess } from './access.js';
import { DshSessionHistory } from './session-history.js';
export interface HostEvent {
    readonly type: string;
    readonly seq: number;
    readonly time?: number;
    readonly data: unknown;
}
export interface HostState {
    readonly cursor: number;
    readonly active: boolean;
    readonly running: boolean;
    readonly queue: readonly {
        readonly rpcId?: string;
        readonly id?: string;
        readonly placement?: 'queued' | 'steering' | 'context';
    }[] | null;
    readonly pendingInput: readonly string[];
}
/** 0.2.2-rc.5 中实际使用的宿主服务切面；不加载另一份宿主或模型 SDK。 */
export interface HostSessionController {
    resolveAgent?(sessionId: string): Promise<{
        readonly agent: HostAgent;
    } | {
        readonly error: {
            readonly code: string;
        };
    }>;
    list?(request: Record<string, never>, signal: AbortSignal): Promise<{
        readonly items: readonly {
            readonly sessionId: string;
            readonly updatedAt: number;
            readonly blank: boolean;
            readonly parentSessionId?: string;
            readonly origin?: string;
            readonly projections?: {
                readonly values: Readonly<Record<string, unknown>>;
            };
        }[];
    }>;
    create(request: {
        workspaceId: string;
        sessionId?: string;
        agentPreset?: string;
    }): Promise<{
        sessionId: string;
        agentPreset?: string;
    }>;
    prompt(request: {
        requestId: string;
        sessionId: string;
        mode: 'queue';
        content: readonly DshPromptPart[];
    }, signal: AbortSignal): Promise<{
        accepted: true;
    }>;
    state(request: {
        sessionId: string;
    }, signal: AbortSignal): Promise<HostState>;
    updateQueue?(request: {
        sessionId: string;
        itemId: string;
        action: {
            kind: 'remove';
        };
    }): Promise<{
        accepted: true;
    }>;
    wait(request: {
        sessionId: string;
        afterSeq: number;
        timeoutMs: number;
        maxMessages: number;
    }, signal: AbortSignal): Promise<{
        reason: 'idle' | 'input-required' | 'timeout';
        state: HostState;
    }>;
    events(request: {
        address: {
            kind: 'session';
            sessionId: string;
        };
        throughSeq?: number;
        beforeSeq?: number;
        maxMessages: number;
    }, signal: AbortSignal): Promise<{
        records: readonly {
            type: 'event';
            event: HostEvent;
        }[];
        hasMore: boolean;
        cursor: number;
    }>;
}
export interface HostWorkspaceRegistry {
    get(workspaceId: string): {
        readonly sessionIds: readonly string[];
        readonly title?: string;
        readonly path?: string;
    } | undefined;
    list?(): readonly {
        readonly id: string;
        readonly title?: string;
        readonly sessionIds: readonly string[];
    }[];
    readonly archivedSessionIds?: readonly string[];
}
export interface HostWorkspaceController {
    rename(request: {
        workspaceId: string;
        title: string;
    }): Promise<{
        workspace: {
            workspaceId: string;
            title: string;
        };
    }>;
}
export interface DshHostIntegration {
    readonly host: HostControlContext;
    readonly interactions: HostInteractions;
    access?: HostAccess;
}
export declare function object(value: unknown): Record<string, unknown>;
export declare class DshHostGateway implements DshGateway {
    private readonly controller;
    private readonly workspaces;
    private readonly store;
    private readonly integration?;
    private readonly files?;
    private readonly submitting;
    readonly sessionHistory: DshSessionHistory;
    constructor(controller: HostSessionController, workspaces: HostWorkspaceRegistry, store: BackendRepository, integration?: DshHostIntegration | undefined, files?: DshFileBridge | undefined);
    workspaceTitle(id: string): string | undefined;
    renameWorkspace(id: string, title: string, signal: AbortSignal): Promise<string>;
    workspaceTopics(id: string, limit: number, signal: AbortSignal): Promise<readonly string[]>;
    get fileSupport(): {
        input: boolean;
        output: boolean;
        acceptedMediaTypes: readonly string[] | undefined;
        readOnDemand: true | undefined;
    };
    private assertWorkspace;
    /** 返回是否从磁盘恢复了 Agent，调用方据此刷新宿主的队列快照。 */
    private prepareAccess;
    private restoreAgent;
    private sessionState;
    private assertSession;
    resumeSession(session: DshSession, signal: AbortSignal): Promise<void>;
    createSession(request: DshCreateSessionRequest, signal: AbortSignal): Promise<DshSession>;
    submitTask(request: DshSubmitTaskRequest, signal: AbortSignal): Promise<DshTaskRef>;
    private ref;
    private record;
    private eventsAfter;
    getTask(task: DshTaskRef, signal: AbortSignal): Promise<DshTaskSnapshot>;
    waitForTask(task: DshTaskRef, signal: AbortSignal): Promise<DshTaskOutcome>;
    isSessionBusy(session: DshSession, signal: AbortSignal): Promise<boolean>;
    cancelTask(task: DshTaskRef, signal: AbortSignal): Promise<void>;
    respondToInteraction(task: DshTaskRef, response: DshInteractionResponse, signal: AbortSignal): Promise<void>;
}
