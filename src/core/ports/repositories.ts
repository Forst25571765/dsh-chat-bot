import type { ChatMessage, ReplyAddress, ReplyContent } from '../contracts.js'
import type { BackendSession, TaskOutcome } from './backend.js'
import type { FileDescriptor, FileOrigin, FileRef, FileScope } from './files.js'

export type OwnerPermissionMode = 'strict' | 'bypass'

export interface OwnerPermissionState {
  readonly global?: OwnerPermissionMode
  readonly workspace?: OwnerPermissionMode
  readonly effective: OwnerPermissionMode
}

export interface OwnerFileEntry extends FileRef {
  readonly sessionId: string
  readonly origin: FileOrigin
  readonly pending: boolean
  readonly version?: number
}

export interface NativeFileContext {
  readonly sessionId: string
  readonly scope: FileScope
  readonly inputs?: readonly FileRef[]
  readonly receipt?: string
}

export interface SessionBinding {
  readonly key: string
  readonly session: BackendSession
  readonly state: 'creating' | 'ready' | 'reset'
  readonly generation?: number
  readonly attachmentInputsAdmitted?: true
  readonly ownerId?: string
}

export interface TaskRecord {
  readonly ownerFiles?: true
  readonly confirmTools?: true
  readonly requestId: string
  readonly routeKey: string
  readonly session: BackendSession
  readonly message: ChatMessage
  readonly replyAddress?: ReplyAddress
  readonly createdAt?: number
  readonly finishedAt?: number
  readonly phase: 'prepared' | 'submitted' | 'uncertain' | 'finished'
  readonly afterSeq: number
  readonly referenceFacts?: readonly import('./backend.js').ReferenceFact[]
  readonly inputText?: string
  readonly inputFiles?: readonly FileDescriptor[]
  readonly fileScope?: FileScope
  readonly turn?: number
  readonly cancelRequested?: boolean
  readonly inputUnavailable?: boolean
  readonly outcome?: TaskOutcome
  readonly reply?: {
    readonly text: string
    readonly state: 'ready' | 'sending' | 'sent' | 'unknown'
  }
}

export interface InputQuestion {
  readonly id: string
  readonly question: string
  readonly detail?: string
  readonly options?: readonly { readonly label: string }[]
  readonly multiSelect?: boolean
  readonly intent?: { readonly kind: string }
}

export interface InteractionRecord {
  readonly nativeApproval?: true
  readonly id: string
  readonly taskId: string
  readonly turn: number
  readonly kind: 'approval' | 'input'
  readonly prompt: string
  readonly expiresAt: number
  readonly state: 'pending' | 'answered' | 'expired' | 'cancelled' | 'lost'
  readonly questions?: readonly InputQuestion[]
  /** 由工作区编辑工具创建的确认，允许在原私聊用“确认”或“取消”回答。 */
  readonly workspaceEdit?: true
  readonly responseRequestId?: string
  readonly hostCallId?: string
}

export interface CommandRecord {
  readonly id: string
  readonly routeKey: string
  readonly message: ChatMessage
  readonly replyAddress?: ReplyAddress
  readonly taskId?: string
  readonly phase: 'pending' | 'done'
  readonly commandId?: string
  readonly args?: string
  readonly permissions?: readonly string[]
}

export interface OutboxRecord extends ReplyContent {
  readonly ownerWorkspace?: string
  readonly id: string
  readonly routeKey: string
  readonly taskId?: string
  readonly interactionId?: string
  readonly message: ChatMessage
  readonly address?: ReplyAddress
  readonly kind: 'result' | 'interaction' | 'notice' | 'command' | 'detail' | 'page'
  /** 兼容已送达的旧分页消息，引用时转为读取原任务的详细摘要。 */
  readonly nextOffset?: number
  readonly historyScope?: 'all' | 'own_bot'
  readonly state: 'ready' | 'sending' | 'sent' | 'unknown' | 'expired' | 'blocked'
}

export interface EventRecord {
  readonly nativeFiles?: NativeFileContext
  readonly id: string
  readonly workspaceId?: string
  readonly message: ChatMessage
  readonly kind: 'task' | 'command' | 'expand'
  readonly commandId?: string
  readonly args?: string
  readonly inputText?: string
}

export interface MemoryItem {
  readonly id: string
  readonly scope: string
  readonly text: string
  readonly authorId: string
  readonly sourceMessageId: string
  readonly createdAt: number
  readonly deleted?: boolean
}

export interface ReplyContextRecord {
  readonly id: string
  readonly platform: string
  readonly accountId: string
  readonly chatId: string
  readonly messageId: string
  readonly receivedAt: number
  readonly expiresAt?: number
  readonly data: string
}

export interface SessionHistoryRepository {
  sessionBindings(): readonly SessionBinding[]
  sessionOwner(binding: SessionBinding): string | undefined
  selectedSession(key: string): BackendSession | undefined
  selectSession(key: string, requestId: string, session: BackendSession): void
}

export interface BotRepository {
  ownerFiles?(scope: FileScope, pendingSession?: string): OwnerFileEntry[]
  hasNativeInputs?(sessionId: string): boolean
  readonly sessionHistory?: SessionHistoryRepository
  transaction<T>(operation: () => T): T
  getBinding(key: string): SessionBinding | undefined
  bindingForSession(sessionId: string): SessionBinding | undefined
  saveBinding(binding: SessionBinding): void
  resetBinding(key: string, requestId: string): void
  getWorkspaceSelection?(key: string): string | undefined
  setWorkspaceSelection?(key: string, workspaceId: string, clearSessions?: readonly string[]): void
  getOwnerPermission?(scope: string): OwnerPermissionMode | undefined
  setOwnerPermission?(scope: string, mode: OwnerPermissionMode | undefined): void
  bindingHistory(key: string): SessionBinding[]
  getTask(id: string): TaskRecord | undefined
  saveTask(task: TaskRecord): void
  pendingTasksForSession(sessionId: string): TaskRecord[]
  tasksForRoute(key: string, recent?: { senderId: string; limit: number }): TaskRecord[]
  attachmentTasksFor?(message: ChatMessage): TaskRecord[]
  recoverableTasks(): TaskRecord[]
  getInteraction(id: string): InteractionRecord | undefined
  saveInteraction(value: InteractionRecord): void
  interactionsForTask(id: string): InteractionRecord[]
  getCommand(id: string): CommandRecord | undefined
  saveCommand(value: CommandRecord): void
  interruptedCommands(): CommandRecord[]
  enqueueOutbox(value: OutboxRecord): OutboxRecord
  getOutbox(id: string): OutboxRecord | undefined
  outboxWithState(state: OutboxRecord['state'], afterId?: string): OutboxRecord[]
  hasPendingReplies(key: string): boolean
  setOutboxState(id: string, state: OutboxRecord['state']): void
  claimOutbox(id: string): boolean
  getEvent(id: string): EventRecord | undefined
  admitEvent(value: EventRecord): EventRecord
  getMemory(id: string): MemoryItem | undefined
  memoriesForScopes(scopes: readonly string[]): MemoryItem[]
  putMemory(item: MemoryItem): MemoryItem
  deleteMemory(id: string): void
  putReplyContext(value: ReplyContextRecord): void
  getReplyContext(id: string): ReplyContextRecord | undefined
  bindBotIdentity(botId: string, channels: readonly { platform: string; accountId: string }[]): void
  close(): void
}

export type ReplyContextRepository = Pick<BotRepository, 'putReplyContext' | 'getReplyContext'>
export type SessionRepository = Pick<BotRepository, 'getBinding' | 'saveBinding' | 'resetBinding' | 'bindingHistory'
  | 'getWorkspaceSelection' | 'setWorkspaceSelection'> & Partial<Pick<BotRepository, 'getEvent'>>
export type TaskRepository = Pick<BotRepository, 'getTask' | 'saveTask' | 'pendingTasksForSession' | 'tasksForRoute' | 'recoverableTasks'>
export type MemoryRepository = Pick<BotRepository, 'getMemory' | 'memoriesForScopes' | 'putMemory' | 'deleteMemory'>
export type CommandRepository = Pick<BotRepository, 'getCommand' | 'saveCommand' | 'interruptedCommands' | 'getEvent' | 'admitEvent'>
export type OutboxRepository = Pick<BotRepository, 'enqueueOutbox' | 'getOutbox' | 'outboxWithState' | 'hasPendingReplies' | 'setOutboxState' | 'claimOutbox'>
export type BackendRepository = Pick<BotRepository, 'getBinding' | 'getTask' | 'saveTask' | 'pendingTasksForSession'>
  & Partial<Pick<BotRepository, 'saveBinding' | 'sessionHistory' | 'bindingForSession' | 'getEvent' | 'hasNativeInputs'>>
export type PermissionsRepository = Pick<BotRepository, 'getOwnerPermission' | 'setOwnerPermission'>
export type InteractionRepository = Pick<BotRepository, 'getTask' | 'saveTask' | 'pendingTasksForSession' | 'getInteraction' | 'saveInteraction' | 'interactionsForTask'>
  & Partial<Pick<BotRepository, 'getOwnerPermission'>>
