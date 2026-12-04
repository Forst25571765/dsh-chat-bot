import type { AuthorizedContext, ChannelAccessPolicy, ChannelIdentity, ChatMessage } from './contracts.js';
import type { TaskRecord } from './ports/repositories.js';
export declare const basicPermissions: readonly ["help.read", "chat.submit", "session.reset", "task.read", "task.stop", "interaction.answer", "memory.read", "memory.write", "memory.delete"];
/** 来源账号与业务操作分开校验；管理员身份只来自渠道配置。 */
export declare class AuthorizationService {
    readonly botId: string;
    private readonly policies;
    constructor(botId: string, policies: () => readonly ChannelAccessPolicy[]);
    isAdministrator(message: ChatMessage): boolean;
    modeFor(message: ChatMessage): 'restricted' | 'operator';
    requireAdministrator(message: ChatMessage): AuthorizedContext;
    identities(): readonly ChannelIdentity[];
    policy(message: ChatMessage): ChannelAccessPolicy | undefined;
    authorize(message: ChatMessage, source?: ChannelIdentity): AuthorizedContext;
    require(message: ChatMessage, permission: string, source?: ChannelIdentity): AuthorizedContext;
    allowed(message: ChatMessage, permissions?: readonly string[]): boolean;
    owns(task: TaskRecord, message: ChatMessage, routeKey: string): boolean;
}
