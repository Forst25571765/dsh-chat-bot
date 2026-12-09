import type { ChatMessage, ChannelAccessPolicy } from './contracts.js';
import type { BackendGateway, ConversationRoute, BackendSession } from './ports/backend.js';
import type { BotRepository, SessionRepository } from './ports/repositories.js';
export type GroupSessionMode = 'shared' | 'per-user';
export interface SessionPolicy {
    readonly workspaceId: string;
    readonly presetId?: string;
    readonly groupSessionMode: GroupSessionMode;
    readonly channels?: readonly ChannelAccessPolicy[];
}
/** 会话策略的唯一执行位置：私聊按聊天绑定，群聊按配置共享或按成员隔离。 */
export declare function routeFor(message: ChatMessage, policy: SessionPolicy): ConversationRoute;
export declare function routeKey(route: ConversationRoute): string;
/** 与工作区、策略无关的稳定投递身份。旧 qq- 前缀保留兼容，摘要始终包含真实平台和账号。 */
export declare function requestIdFor(message: ChatMessage): string;
export declare class SessionRouter {
    readonly policy: SessionPolicy;
    private readonly store;
    private readonly gateway;
    private readonly creationQueue;
    private modeFor?;
    constructor(policy: SessionPolicy, store: SessionRepository & Partial<Pick<BotRepository, 'getEvent' | 'sessionHistory'>>, gateway: Pick<BackendGateway, 'createSession' | 'fileSupport'>);
    setModeResolver(resolve: (message: ChatMessage) => 'restricted' | 'operator'): void;
    routeFor(message: ChatMessage): ConversationRoute;
    quotedEvent(message: ChatMessage): import("./ports/repositories.js").EventRecord | undefined;
    private discussionRoute;
    private routeForScope;
    keyFor(message: ChatMessage): string;
    currentSession(key: string): BackendSession | undefined;
    taskKeysFor(message: ChatMessage): readonly string[];
    taskKeyFor(message: ChatMessage, session: BackendSession): string;
    getOrCreate(message: ChatMessage, signal: AbortSignal): Promise<BackendSession>;
    reset(message: ChatMessage, requestId: string, signal: AbortSignal, assertIdle: (session: BackendSession) => Promise<void>): Promise<void>;
    resume(message: ChatMessage, requestId: string, signal: AbortSignal, resolve: (current: BackendSession | undefined) => Promise<BackendSession>): Promise<BackendSession>;
}
