import { createHash, randomUUID } from 'node:crypto'
import type { ChatMessage, ChannelAccessPolicy } from './contracts.js'
import { KeyedQueue } from './queue.js'
import { BotError } from './errors.js'
import type { BackendGateway, ConversationRoute, BackendSession } from './ports/backend.js'
import type { BotRepository, SessionRepository } from './ports/repositories.js'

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
    ...(route.attachmentMessageId === undefined ? [] : [route.attachmentMessageId]),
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
  private canSelectWorkspace?: (message: ChatMessage) => boolean

  constructor(
    readonly policy: SessionPolicy,
    private readonly store: SessionRepository & Partial<Pick<BotRepository, 'sessionHistory'>>,
    private readonly gateway: Pick<BackendGateway, 'createSession' | 'fileSupport' | 'workspaceTitle'>,
  ) {}

  setModeResolver(resolve: (message: ChatMessage) => 'restricted' | 'operator'): void { this.modeFor = resolve }
  setWorkspaceAccessResolver(resolve: (message: ChatMessage) => boolean): void { this.canSelectWorkspace = resolve }

  private selectionKey(message: ChatMessage): string | undefined {
    if (this.canSelectWorkspace?.(message)) {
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
    return event.workspaceId && this.workspaceAllowed(message, event.workspaceId) ? event.workspaceId : this.policy.workspaceId
  }

  fileWorkspaceFor(message: ChatMessage): string {
    return this.store.getEvent?.(requestIdFor(message))?.nativeFiles?.scope.workspaceId ?? this.workspaceFor(message)
  }

  workspaceAllowed(message: ChatMessage, workspaceId: string): boolean {
    return workspaceId === this.policy.workspaceId
      || Boolean(this.canSelectWorkspace?.(message) && this.policy.workspaceIds?.includes(workspaceId))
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
    const oldKey = routeKey(this.routeForWorkspace(message, this.currentWorkspace(message)))
    const newKey = routeKey(this.routeForWorkspace(message, selected.id))
    this.store.setWorkspaceSelection(key, selected.id, oldKey === newKey ? [oldKey] : [oldKey, newKey])
    return selected.title
  }

  queueKeyFor(message: ChatMessage, hasIncomingFiles = false): string {
    return this.selectionKey(message) ?? (hasIncomingFiles && this.gateway.fileSupport?.readOnDemand
      ? routeKey(this.routeForScope(message, true)) : this.keyFor(message))
  }

  routeFor(message: ChatMessage): ConversationRoute {
    // 只有准入时已核对并固定原生会话的消息才能绕开独立附件讨论。
    if (this.store.getEvent?.(requestIdFor(message))?.nativeFiles) return this.routeForScope(message, false)
    if (this.gateway.fileSupport?.readOnDemand) {
      if (message.attachments?.length) return this.discussionRoute(message, message.messageId)
      if (message.replyToMessageId) {
        const original = this.quotedEvent(message)
        if (!original || (original.kind === 'task' && original.message.attachments?.length)) {
          return this.discussionRoute(message, message.replyToMessageId)
        }
      }
    }
    return this.routeForScope(message, false)
  }

  quotedEvent(message: ChatMessage) {
    if (!message.replyToMessageId) return
    return this.store.getEvent?.(requestIdFor({ ...message, messageId: message.replyToMessageId }))
  }

  private discussionRoute(message: ChatMessage, attachmentMessageId: string): ConversationRoute {
    return { workspaceId: this.workspaceFor(message), platform: message.platform, botId: message.botId,
      chatType: message.chatType, chatId: message.chatId, threadId: message.threadId,
      attachmentReading: true, attachmentMessageId }
  }

  private routeForScope(message: ChatMessage, attachmentReading: boolean): ConversationRoute {
    return this.routeForWorkspace(message, this.workspaceFor(message), attachmentReading)
  }

  routeForWorkspace(message: ChatMessage, workspaceId: string, attachmentReading = false): ConversationRoute {
    const route = routeFor(message, this.policy)
    const restricted = this.modeFor?.(message) === 'restricted'
    return { ...route, workspaceId, ...(workspaceId !== this.policy.workspaceId ? { workspaceReading: true } : {}),
      ...(restricted ? { executionMode: 'restricted' } : {}),
      ...(attachmentReading ? { attachmentReading: true } : {}),
      ...((restricted || attachmentReading) && message.chatType === 'group' ? { memberId: message.senderId } : {}) }
  }

  keyFor(message: ChatMessage): string { return routeKey(this.routeFor(message)) }

  selectedNative(message: ChatMessage): BackendSession | undefined {
    const key = routeKey(this.routeForWorkspace(message, this.currentWorkspace(message)))
    const session = this.store.sessionHistory?.selectedSession(key)
    if (session?.native) return session
  }

  currentSession(key: string): BackendSession | undefined {
    const selected = this.store.sessionHistory?.selectedSession(key)
    if (selected) return selected
    const binding = this.store.getBinding(key)
    return binding?.state === 'ready' ? binding.session : undefined
  }

  taskKeysFor(message: ChatMessage): readonly string[] {
    const regular = routeKey(this.routeForScope(message, false))
    const keys = new Set([regular, routeKey(this.routeForScope(message, true))])
    const selected = this.store.sessionHistory?.selectedSession(regular)
    if (selected) keys.add(this.taskKeyFor(message, selected))
    return [...keys]
  }

  taskKeyFor(message: ChatMessage, session: BackendSession): string {
    const { attachmentMessageId, attachmentReading, workspaceId: original } = session.route
    const workspaceId = this.workspaceAllowed(message, original) ? original : this.workspaceFor(message)
    return routeKey(attachmentMessageId === undefined ? this.routeForWorkspace(message, workspaceId, attachmentReading)
      : { ...this.discussionRoute(message, attachmentMessageId), workspaceId })
  }

  getOrCreate(message: ChatMessage, signal: AbortSignal): Promise<BackendSession> {
    const route = this.routeFor(message)
    const key = routeKey(route)
    return this.creationQueue.run(key, async () => {
      signal.throwIfAborted()
      const selected = this.store.sessionHistory?.selectedSession(key)
      if (selected) return selected
      let binding = this.store.getBinding(key)
      if (binding?.state === 'ready') return binding.session
      if (!binding || binding.state === 'reset') {
        binding = {
          key, state: 'creating',
          generation: binding?.generation ?? 1,
          ownerId: route.chatType === 'direct' ? message.senderId : route.memberId,
          session: { route, sessionId: botSessionPrefix + randomUUID(), presetId: this.policy.presetId },
        }
        // 先记录期望 ID，进程在宿主创建后退出也能核对同一创建意图。
        this.store.saveBinding(binding)
      }
      const session = await this.gateway.createSession({
        route: binding.session.route, sessionId: binding.session.sessionId, presetId: binding.session.presetId,
      }, signal)
      this.store.saveBinding({ ...binding, state: 'ready', session, generation: binding.generation ?? 1 })
      signal.throwIfAborted()
      return session
    })
  }

  async reset(message: ChatMessage, requestId: string, signal: AbortSignal,
    assertIdle: (session: BackendSession) => Promise<void>): Promise<void> {
    const key = this.keyFor(message)
    await this.creationQueue.run(key, async () => {
      signal.throwIfAborted()
      const current = this.currentSession(key)
      if (current) await assertIdle(current)
      signal.throwIfAborted()
      this.store.resetBinding(key, requestId)
    })
  }

  async resume(message: ChatMessage, requestId: string, signal: AbortSignal,
    resolve: (current: BackendSession | undefined) => Promise<BackendSession>): Promise<BackendSession> {
    const history = this.store.sessionHistory
    if (!history) throw new BotError('HISTORY_UNAVAILABLE', '当前存储未接入会话切换。')
    const key = this.keyFor(message)
    return this.creationQueue.run(key, async () => {
      signal.throwIfAborted()
      const target = await resolve(this.currentSession(key))
      signal.throwIfAborted()
      history.selectSession(key, requestId, target)
      return target
    })
  }
}
