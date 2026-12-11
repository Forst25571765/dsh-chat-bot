import type { AuthorizationService } from '../core/authorization.js';
import type { BackendSession } from '../core/ports/backend.js';
import type { BotRepository } from '../core/ports/repositories.js';
import type { HostAgent, HostControlContext } from './interactions.js';
interface Execution {
    readonly name: string;
    readonly agent?: HostAgent;
}
export interface HostScopedTools {
    get(name: string): unknown;
    restrict(filter: {
        readonly allow: readonly string[];
    }): () => void;
    guard(check: (execution: Execution) => string | undefined): () => void;
}
/** 固定版本 DSH 的作用域限制和最终执行守卫；不依靠模型识别用户角色。 */
export declare class HostAccess {
    private readonly host;
    private readonly store;
    private readonly auth;
    private readonly workspaceIds;
    private readonly workspaceEditing;
    private closed;
    private readonly dispose;
    private readonly stopTracking;
    private readonly nativeTurns;
    constructor(host: HostControlContext, store: Pick<BotRepository, 'getTask' | 'pendingTasksForSession' | 'bindingForSession' | 'sessionHistory'>, auth: AuthorizationService, workspaceIds?: readonly string[], workspaceEditing?: boolean);
    prepare(session: BackendSession): void;
    isAttachmentSession(agent: HostAgent): boolean;
    isWorkspaceSession(agent: HostAgent): boolean;
    isWorkspaceEditSession(agent: HostAgent): boolean;
    private ownerBinding;
    private workspaceEditable;
    workspaceEditTask(agent: HostAgent | undefined): import("../core/ports/repositories.js").TaskRecord;
    private workspaceReadable;
    workspaceTask(agent: HostAgent | undefined): import("../core/ports/repositories.js").TaskRecord;
    attachment(agent: HostAgent | undefined, fileId: string): {
        task: import("../core/ports/repositories.js").TaskRecord;
        file: import("../core/index.js").FileDescriptor;
    };
    private currentTask;
    private nativeBotTurn;
    private denial;
    close(): void;
}
export {};
