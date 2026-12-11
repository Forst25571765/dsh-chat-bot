import type { AuthorizedContext, ChannelAccessPolicy, ChannelIdentity, ChatMessage } from './contracts.js';
import type { TaskRecord } from './ports/repositories.js';
import type { CommandPolicy } from './commands/registry.js';
import type { HistoryGrant } from './config.js';
import type { BackendSession } from './ports/backend.js';
export declare const basicPermissions: readonly ["help.read", "chat.submit", "session.reset", "task.read", "task.stop", "interaction.answer", "memory.read", "memory.write", "memory.delete"];
/** 来源账号与业务操作分开校验；管理员身份只来自渠道配置。 */
export declare class AuthorizationService {
    readonly botId: string;
    private readonly policies;
    private readonly historyGrants;
    private commandScope?;
    constructor(botId: string, policies: () => readonly ChannelAccessPolicy[], historyGrants?: () => readonly HistoryGrant[]);
    isOwner(message: ChatMessage): boolean;
    isAdministrator(message: ChatMessage): boolean;
    modeFor(message: ChatMessage): 'restricted' | 'operator';
    requireAdministrator(message: ChatMessage): AuthorizedContext;
    /** 命令声明的能力只授予本次调用，不改变用户角色或模型工具权限。 */
    forCommand(message: ChatMessage, command: CommandPolicy, source?: ChannelIdentity): AuthorizationService;
    commandAllowed(message: ChatMessage, command: CommandPolicy): boolean;
    identities(): readonly ChannelIdentity[];
    policy(message: Pick<ChatMessage, 'platform' | 'botId'>): ChannelAccessPolicy | undefined;
    authorize(message: ChatMessage, source?: ChannelIdentity): AuthorizedContext;
    require(message: ChatMessage, permission: string, source?: ChannelIdentity): AuthorizedContext;
    allowed(message: ChatMessage, permissions?: readonly string[]): boolean;
    historyScope(message: ChatMessage): 'all' | 'own_bot';
    requireResumeAccess(message: ChatMessage, session: BackendSession): void;
    canContinue(message: ChatMessage, session: BackendSession): boolean;
    owns(task: TaskRecord, message: ChatMessage, routeKey: string): boolean;
}
