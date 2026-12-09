import type { HistoryMessage, SessionHistoryGateway } from '../core/ports/backend.js';
import type { BackendRepository } from '../core/ports/repositories.js';
import { type HostEvent, type HostSessionController, type HostWorkspaceRegistry } from './dsh-host-gateway.js';
export interface HostTitleReader {
    readTitle(sessionId: string, signal: AbortSignal): Promise<{
        readonly title: string;
    } | undefined>;
}
export declare function botRequestId(event: HostEvent): string | undefined;
export declare function historyError(error: unknown): unknown;
export declare class DshSessionHistory implements SessionHistoryGateway {
    private readonly controller;
    private readonly workspaces;
    private readonly store;
    private readonly titles?;
    constructor(controller: HostSessionController, workspaces: HostWorkspaceRegistry, store: Pick<BackendRepository, 'getTask'>, titles?: HostTitleReader | undefined);
    list(signal: AbortSignal): Promise<{
        sessionId: string;
        workspaceId: string | undefined;
        workspaceTitle: string | undefined;
        canResume: boolean;
    }[]>;
    title(sessionId: string, signal: AbortSignal): Promise<string | undefined>;
    private visibleText;
    messages(sessionId: string, signal: AbortSignal, from?: number): Promise<HistoryMessage[]>;
}
