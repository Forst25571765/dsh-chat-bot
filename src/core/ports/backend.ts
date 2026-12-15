import type { ChatMessage, ReplyAddress } from '../contracts.js'
import type { BackendFileSupport, FileDescriptor, FileRef, FileScope } from './files.js'

/** 核心持有的后端执行契约，宿主适配器实现这些能力。 */
export interface ConversationRoute extends Pick<
  ChatMessage, 'platform' | 'botId' | 'chatType' | 'chatId' | 'threadId'
> {
  readonly workspaceId: string
  /** 群按成员隔离时填写；群共享和私聊省略。不能使用昵称代替。 */
  readonly memberId?: string
  /** 缺省为管理员操作路线；受限会话使用独立绑定键。 */
  readonly executionMode?: 'restricted'
  /** 额外工作区的专用会话。Bot 主人可在 QQ 私聊中读取项目文件并确认编辑。 */
  readonly workspaceReading?: true
  /** 托管附件在单独的只读会话中按需读取。 */
  readonly attachmentReading?: true
  /** 只读讨论绑定到最初携带附件的消息。 */
  readonly attachmentMessageId?: string
}

export interface CreateSessionRequest {
  readonly route: ConversationRoute
  /** 省略时使用宿主默认配置；模型和密钥由各人的 DSH 配置管理。 */
  readonly presetId?: string
  /** 创建意图先持久化，宿主调用中断后按同一 ID 核对。 */
  readonly sessionId?: string
}

export interface BackendSession {
  readonly sessionId: string
  readonly route: ConversationRoute
  readonly presetId?: string
  readonly resumedBy?: string
  /** 从另一个 Bot 工作区继续时，当前聊天保存会话选择使用的路由键。 */
  readonly resumeKey?: string
  /** 原生会话的宿主归属。未登记工作区的原生会话只有会话 ID。 */
  readonly native?: { readonly workspaceId?: string }
}

export function sessionWorkspaceId(session: BackendSession): string {
  return session.native?.workspaceId ?? session.route.workspaceId
}

export interface HostHistorySession {
  readonly sessionId: string
  readonly workspaceId?: string
  readonly workspaceTitle?: string
  readonly canResume: boolean
}

export interface HistoryMessage {
  readonly seq: number
  readonly time: number
  readonly role: 'user' | 'assistant'
  readonly text: string
}

export interface SessionHistoryGateway {
  list(signal: AbortSignal): Promise<readonly HostHistorySession[]>
  title(sessionId: string, signal: AbortSignal): Promise<string | undefined>
  messages(sessionId: string, signal: AbortSignal, from?: number): Promise<readonly HistoryMessage[]>
}

/** 结果、查询、停止和交互都必须定位到同一个具体回合。 */
export interface TaskRef {
  readonly workspaceId: string
  readonly sessionId: string
  readonly runId: string
}

/** 由上层完成受众授权的参考资料；适配器不得把它提升为系统指令。 */
export interface ReferenceFact {
  readonly id: string
  readonly spaceId: string
  readonly text: string
}

export interface SubmitTaskRequest {
  readonly ownerFiles?: true
  readonly session: BackendSession
  readonly message: ChatMessage
  /** 对同一投递保持稳定；实现须在工作区和会话内按此键防止重复提交。 */
  readonly requestId: string
  readonly referenceFacts?: readonly ReferenceFact[]
  /** 解析后供模型使用的文本；原始投递正文仍用于去重与校验。 */
  readonly inputText?: string
  readonly replyAddress?: ReplyAddress
  /** 已经核心授权的输入文件元数据，原始附件引用保留在 message 中。 */
  readonly inputFiles?: readonly FileDescriptor[]
  readonly fileScope?: FileScope
}

export interface TaskInteraction {
  readonly interactionId: string
  readonly kind: 'approval' | 'input'
  readonly prompt: string
  readonly expiresAt?: number
}

export type InteractionResponse =
  | { readonly interactionId: string; readonly kind: 'approval'; readonly approved: boolean; readonly requestId?: string }
  | { readonly interactionId: string; readonly kind: 'input'; readonly text: string; readonly requestId?: string }

/** waitForTask 遇到交互等待也会返回；回答后可再次等待同一个回合。 */
export type TaskOutcome =
  | { readonly task: TaskRef; readonly state: 'waiting'; readonly interaction?: TaskInteraction; readonly interactions?: readonly TaskInteraction[] }
  | { readonly task: TaskRef; readonly state: 'completed'; readonly text: string; readonly files?: readonly FileRef[] }
  | { readonly task: TaskRef; readonly state: 'cancelled' }
  | {
    readonly task: TaskRef
    readonly state: 'failed'
    /** 只返回可展示的错误，不携带密钥或原始供应商响应。 */
    readonly error: { readonly code: string; readonly message: string }
  }

export type TaskSnapshot =
  | { readonly task: TaskRef; readonly state: 'queued' }
  | { readonly task: TaskRef; readonly state: 'running' }
  | TaskOutcome

/**
 * 平台适配器只收发消息，控制处理器先鉴权，再调用此边界。
 *
 * 实现须校验 message 与 session.route 的平台、Bot 和聊天一致，
 * 并将宿主会话、回合及交互 ID 映射到这些项目类型。
 * AbortSignal 取消本次 API 操作或等待，不代表宿主回合已停止；
 * 停止任务必须显式调用 cancelTask。提交结果不明时按 requestId 核实，
 * 不得盲目重复提交。调用方负责在每次查询、取消和回答前核实授权及归属。
 */
export interface BackendGateway {
  /** 只查询部署允许的具体 ID，未登记时返回 undefined。 */
  workspaceTitle?(id: string): string | undefined
  /** 更新宿主登记的显示名称，返回宿主实际保存的名称。 */
  renameWorkspace?(id: string, title: string, signal: AbortSignal): Promise<string>
  /** 只返回本工作区中非机器人会话的近期标题，按最近活动排序。 */
  workspaceTopics?(id: string, limit: number, signal: AbortSignal): Promise<readonly string[]>
  /** 省略表示不支持文件，调用方必须明确拒绝附件而非只提交正文。 */
  readonly fileSupport?: BackendFileSupport
  readonly sessionHistory?: SessionHistoryGateway
  createSession(request: CreateSessionRequest, signal: AbortSignal): Promise<BackendSession>
  createNativeSession?(request: CreateSessionRequest, owner: string, signal: AbortSignal): Promise<BackendSession>
  resumeSession?(session: BackendSession, signal: AbortSignal): Promise<void>
  submitTask(request: SubmitTaskRequest, signal: AbortSignal): Promise<TaskRef>
  getTask(task: TaskRef, signal: AbortSignal): Promise<TaskSnapshot>
  waitForTask(task: TaskRef, signal: AbortSignal): Promise<TaskOutcome>
  isSessionBusy(session: BackendSession, signal: AbortSignal): Promise<boolean>
  /** 仅在宿主能确认原会话已删除时，允许 /new 解除失效绑定。 */
  isSessionDeleted?(session: BackendSession, signal: AbortSignal): Promise<boolean>
  cancelTask(task: TaskRef, signal: AbortSignal): Promise<void>
  respondToInteraction(
    task: TaskRef, response: InteractionResponse, signal: AbortSignal
  ): Promise<void>
}

/** 保留供纯消息调用方使用的最小切面。 */
export type MessageGateway = Pick<BackendGateway, 'createSession' | 'submitTask' | 'getTask' | 'waitForTask'>

/** 旧网关子路径的类型名称保持兼容。 */
export type DshCreateSessionRequest = CreateSessionRequest
export type DshInteractionResponse = InteractionResponse
export type DshSubmitTaskRequest = SubmitTaskRequest
export type DshTaskSnapshot = TaskSnapshot
export type DshTaskOutcome = TaskOutcome
export type DshReferenceFact = ReferenceFact
export type DshMessageGateway = MessageGateway
export type DshInteraction = TaskInteraction
export type DshTaskRef = TaskRef
export type DshSession = BackendSession
export type DshRoute = ConversationRoute
export type DshGateway = BackendGateway
