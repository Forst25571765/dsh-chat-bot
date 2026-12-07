import { createHash, randomUUID } from 'node:crypto'
import type { ChatMessage, ChannelAccessPolicy } from './contracts.js'
import { KeyedQueue } from './queue.js'
import { BotError } from './errors.js'
import type { BackendGateway, ConversationRoute, BackendSession } from './ports/backend.js'
import type { SessionRepository } from './ports/repositories.js'

export type GroupSessionMode = 'shared' | 'per-user'
export const botSessionPrefix = 'bot-session-'

export interface SessionPolicy {
  readonly workspaceId: string
  readonly workspaceIds?: readonly string[]
  readonly presetId?: string
  readonly groupSessionMode: GroupSessionMode
  readonly channels?: readonly ChannelAccessPolicy[]
}

/** 会话策略的唯一执行位置：私聊按聊天绑定，群聊按配置共享或按成员隔离。 */
export function routeFor(message: ChatMessage, policy: SessionPolicy): ConversationRoute {
  const mode = policy.channels?.find(value => value.platform === message.platform && value.accountId === message.botId)?.groupSessionMode ?? policy.groupSessionMode
  return {
    workspaceId: policy.workspaceId,
    platform: message.platform,
    botId: message.botId,
    chatType: message.chatType,
    chatId: message.chatId,
    threadId: message.threadId ?? '',
    ...(message.chatType === 'group' && mode === 'per-user'
      ? { memberId: message.senderId } : {}),
  }
}

export function routeKey(route: ConversationRoute): string {
  return JSON.stringify([
    route.workspaceId, route.platform, route.botId, route.chatType,
    route.chatId, route.threadId ?? '', route.memberId ? 'per-user' : 'shared', route.memberId ?? '',
    ...(route.executionMode === 'restricted' ? ['restricted'] : []),
    ...(route.workspaceReading ? ['workspace-read'] : []),
    ...(route.attachmentReading ? ['attachment-read'] : []),
  ])
}

/** 与工作区、策略无关的稳定投递身份。旧 qq- 前缀保留兼容，摘要始终包含真实平台和账号。 */
export function requestIdFor(message: ChatMessage): string {
  return 'qq-' + createHash('sha256').update(JSON.stringify([
    message.platform, message.botId, message.chatType, message.chatId,
    message.threadId ?? '', message.messageId,
  ])).digest('hex')
}

export class SessionRouter {
  private readonly creationQueue = new KeyedQueue()
  private modeFor?: (message: ChatMessage) => 'restricted' | 'operator'

  constructor(
    readonly policy: SessionPolicy,
    private readonly store: SessionRepository,
    private readonly gateway: Pick<BackendGateway, 'createSession' | 'fileSupport' | 'workspaceTitle'>,
  ) {}

  setModeResolver(resolve: (message: ChatMessage) => 'restricted' | 'operator'): void { this.modeFor = resolve }

  private selectionKey(message: ChatMessage): string | undefined {
    if (message.platform === 'qq' && message.chatType === 'direct' && this.modeFor?.(message) === 'operator') {
      return JSON.stringify([message.platform, message.botId, message.chatId, message.senderId])
    }
  }

  currentWorkspace(message: ChatMessage): string {
    const key = this.selectionKey(message)
    const saved = key && this.store.getWorkspaceSelection?.(key)
    return saved && this.policy.workspaceIds?.includes(saved) ? saved : this.policy.workspaceId
  }

  workspaceFor(message: ChatMessage): string {
    const event = this.store.getEvent?.(requestIdFor(message))
    if (!event) return this.currentWorkspace(message)
    const pinned = event.workspaceId
    return pinned && this.selectionKey(message) && this.policy.workspaceIds?.includes(pinned) ? pinned : this.policy.workspaceId
  }

  availableWorkspaces(): { id: string; title: string }[] {
    const ids = new Set([this.policy.workspaceId, ...this.policy.workspaceIds ?? []])
    return [...ids].flatMap(id => {
      const title = this.gateway.workspaceTitle ? this.gateway.workspaceTitle(id) : id === this.policy.workspaceId ? id : undefined
      return title ? [{ id, title }] : []
    })
  }

  selectWorkspace(message: ChatMessage, name: string): string {
    const key = this.selectionKey(message)
    if (!key || !this.store.setWorkspaceSelection) throw new BotError('WORKSPACE_SCOPE', '当前聊天无法切换工作区。')
    const available = this.availableWorkspaces()
    const exact = available.find(item => item.id === name)
    const matches = exact ? [exact] : available.filter(item => item.title === name)
    if (matches.length !== 1) throw new BotError('WORKSPACE_SELECTION', '请从可用工作区中选择。名称相同时请使用工作区 ID。')
    const selected = matches[0]!
    this.store.setWorkspaceSelection(key, selected.id)
    return selected.title
  }

  queueKeyFor(message: ChatMessage, hasIncomingFiles = false): string {
    return this.selectionKey(message) ?? (hasIncomingFiles && this.gateway.fileSupport?.readOnDemand
      ? routeKey(this.routeForScope(message, true)) : this.keyFor(message))
  }

  routeFor(message: ChatMessage): ConversationRoute {
    return this.routeForScope(message, Boolean(message.attachments?.length && this.gateway.fileSupport?.readOnDemand))
  }

  private routeForScope(message: ChatMessage, attachmentReading: boolean): ConversationRoute {
    const route = routeFor(message, this.policy)
    const workspaceId = this.workspaceFor(message)
    const restricted = this.modeFor?.(message) === 'restricted'
    return { ...route, workspaceId, ...(workspaceId !== this.policy.workspaceId ? { workspaceReading: true } : {}),
      ...(restricted ? { executionMode: 'restricted' } : {}),
      ...(attachmentReading ? { attachmentReading: true } : {}),
      ...((restricted || attachmentReading) && message.chatType === 'group' ? { memberId: message.senderId } : {}) }
  }

  keyFor(message: ChatMessage): string { return routeKey(this.routeFor(message)) }

  taskKeysFor(message: ChatMessage): readonly string[] {
    return [routeKey(this.routeForScope(message, false)), routeKey(this.routeForScope(message, true))]
  }

  getOrCreate(message: ChatMessage, signal: AbortSignal): Promise<BackendSession> {
    const route = this.routeFor(message)
    const key = routeKey(route)
    return this.creationQueue.run(key, async () => {
      signal.throwIfAborted()
      let binding = this.store.getBinding(key)
      if (binding?.state === 'ready') return binding.session
      if (!binding || binding.state === 'reset') {
        binding = {
          key, state: 'creating',
          generation: binding?.generation ?? 1,
          session: { route, sessionId: botSessionPrefix + randomUUID(), presetId: this.policy.presetId },
        }
        // 先记录期望 ID，进程在宿主创建后退出也能核对同一创建意图。
        this.store.saveBinding(binding)
      }
      const session = await this.gateway.createSession({
        route: binding.session.route, sessionId: binding.session.sessionId, presetId: binding.session.presetId,
      }, signal)
      this.store.saveBinding({ key, state: 'ready', session, generation: binding.generation ?? 1 })
      signal.throwIfAborted()
      return session
    })
  }

  async reset(message: ChatMessage, requestId: string, signal: AbortSignal,
    assertIdle: (session: BackendSession) => Promise<void>): Promise<void> {
    const key = this.keyFor(message)
    await this.creationQueue.run(key, async () => {
      signal.throwIfAborted()
      const binding = this.store.getBinding(key)
      if (binding?.state === 'ready') await assertIdle(binding.session)
      signal.throwIfAborted()
      this.store.resetBinding(key, requestId)
    })
  }
}
