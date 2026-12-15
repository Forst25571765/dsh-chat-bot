import type { FileRef, FileTransfer, IncomingAttachment } from './ports/files.js'

/** 平台适配器把收到的文本、附件引用和回复地址绑定在同一次投递中。 */
export interface ChatMessage {
  readonly platform: string
  /** 兼容字段：渠道账号 ID；逻辑 Bot 由运行时绑定。 */
  readonly botId: string
  readonly chatType: 'direct' | 'group'
  readonly chatId: string
  readonly threadId?: string
  readonly senderId: string
  readonly messageId: string
  /** 已定位到 Bot 接收记录的原附件消息 ID。 */
  readonly replyToMessageId?: string
  /** 平台回复索引，也可用于定位已送达的 Bot 摘要。 */
  readonly quotedReplyId?: string
  /** 本条入站消息的 QQ 索引，用于后续准确定位原附件。 */
  readonly messageIndex?: string
  readonly text: string
  /** 被引用消息的纯文本摘要，由核心在任务入队时并入模型输入，不干扰命令与确认解析。 */
  readonly quotedText?: string
  readonly attachments?: readonly FileRef[]
}

export interface ReplyContent {
  readonly text: string
  /** 引用此回复时可以取回的一条详细摘要。 */
  readonly detail?: string
  /** 渠道生成的摘要编号，与详细摘要一同持久化，发送成功后才可使用。 */
  readonly detailCode?: string
  readonly files?: readonly FileRef[]
  /** 附加到命令回执的权限，首次发送和恢复投递都会复查。 */
  readonly permissions?: readonly string[]
}

export interface ReplyReceipt {
  readonly referenceIds: readonly string[]
}

export interface Delivery {
  readonly message: ChatMessage
  readonly incomingFiles?: readonly IncomingAttachment[]
  readonly incomingFilesFromQuote?: true
  readonly replyAddress?: ReplyAddress
  reply(text: string): Promise<ReplyReceipt | void>
}

/** 可持久化的被动回复地址，恢复时仍使用原消息 ID。 */
export interface ReplyAddress {
  readonly platform: string
  readonly botId: string
  readonly chatType: 'direct' | 'group'
  readonly chatId: string
  readonly messageId: string
  readonly receivedAt: number
  readonly version?: number
  readonly contextRef?: string
  readonly expiresAt?: number
}

export interface MessageContext {
  readonly incomingFiles?: readonly IncomingAttachment[]
  readonly incomingFilesFromQuote?: true
  readonly replyAddress?: ReplyAddress
  readonly routeBusy: boolean
  readonly source?: ChannelIdentity
}

export interface ChannelAdapter {
  readonly identity?: ChannelIdentity
  readonly replyPolicy?: ReplyPolicy
  /** 连接持续到 signal 取消。取消后等待正在处理的消息收尾。 */
  listen(receive: (delivery: Delivery) => Promise<void>, signal: AbortSignal, ready?: () => void): Promise<void>
  canReply?(address: ReplyAddress, signal: AbortSignal): boolean | Promise<boolean>
  restore?(address: ReplyAddress): Delivery['reply']
  /** 可选文件发送能力；核心只传递已授权的内容句柄，不传任意 URL 或本机路径。 */
  sendFiles?(address: ReplyAddress, files: readonly FileTransfer[], signal: AbortSignal): Promise<void>
}

export interface TrackedReply extends ReplyContent {
  readonly replyAddress?: ReplyAddress
  fileTransfers?(signal: AbortSignal): Promise<readonly FileTransfer[]>
  sending(signal?: AbortSignal): boolean | void | Promise<boolean | void>
  sent(receipt?: ReplyReceipt | void): void | Promise<void>
  uncertain(): void | Promise<void>
}

export type MessageHandler = (
  message: ChatMessage, signal: AbortSignal, context?: MessageContext
) => string | TrackedReply | undefined | Promise<string | TrackedReply | undefined>

export interface BotRunOptions {
  /** 队列覆盖处理与实际发送，保证同一路线的普通回复顺序。 */
  queueKey?(message: ChatMessage, hasIncomingFiles?: boolean): string
  bypassQueue?(message: ChatMessage, hasIncomingFiles?: boolean): boolean
  ready?(): void
}

export interface ChannelIdentity {
  readonly platform: string
  readonly accountId: string
}

export interface ReplyFormatContext {
  readonly kind: 'answer' | 'command' | 'notice'
  readonly chatType: ChatMessage['chatType']
}

export interface ReplyPolicy {
  format(text: string, sessionId: string, context?: ReplyFormatContext): string
  reader?(chatType: ChatMessage['chatType']): AnswerReader | undefined
  readonly ttlMs?: number
}

export interface AnswerReader {
  readonly expand: string
  /** 渠道可支持从引用或手动输入中提取摘要编号。 */
  expandCode?(message: ChatMessage): string | undefined
  readonly expandHint?: string
  read(source: string, question: string, sessionId: string): Pick<ReplyContent, 'text' | 'detail' | 'detailCode'>
}

export interface ChannelAccessPolicy extends ChannelIdentity {
  readonly enabled?: boolean
  readonly allowedUserIds: readonly string[]
  readonly allowedGroupIds: readonly string[]
  readonly adminUserIds?: readonly string[]
  /** Bot 主人身份，与平台群管理员无关。 */
  readonly ownerUserId?: string
  readonly publicChat?: boolean
  readonly permissions?: readonly string[]
  readonly groupSessionMode?: 'shared' | 'per-user'
}

export interface Principal extends ChannelIdentity {
  readonly botId: string
  readonly senderId: string
}

export interface AuthorizedContext {
  readonly principal: Principal
  readonly message: ChatMessage
  readonly administrator: boolean
}
