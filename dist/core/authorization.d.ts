import type { AuthorizedContext, ChannelAccessPolicy, ChannelIdentity, ChatMessage } from './contracts.js';
import type { TaskRecord } from './ports/repositories.js';
export declare const basicPermissions: readonly ["help.read", "chat.submit", "session.reset", "task.read", "task.stop", "interaction.answer", "memory.read", "memory.write", "memory.delete"];
/** 来源账号与业务操作分开校验；策略每次读取，撤权立即作用于恢复发送。 */
export declare class AuthorizationService {
    readonly botId: string;
    private readonly policies;
    constructor(botId: string, policies: () => readonly ChannelAccessPolicy[]);
    identities(): readonly ChannelIdentity[];
    policy(message: ChatMessage): ChannelAccessPolicy | undefined;
    authorize(message: ChatMessage, source?: ChannelIdentity): AuthorizedContext;
    require(message: ChatMessage, permission: string, source?: ChannelIdentity): AuthorizedContext;
    allowed(message: ChatMessage, permissions?: readonly string[]): boolean;
    owns(task: TaskRecord, message: ChatMessage, routeKey: string): boolean;
}
