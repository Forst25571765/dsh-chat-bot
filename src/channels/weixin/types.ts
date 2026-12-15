import type { ChannelAdapter, ChatMessage } from '../../core/contracts.js'
import type { FileTransfer, IncomingAttachment } from '../../core/ports/files.js'

/** 微信协议客户端契约；适配器可注入实现，真实登录/网络客户端另行提供。 */
export interface WeixinConfig {
  /** 已绑定账号的稳定 Bot 标识，不使用昵称。 */
  readonly botId: string
  /** 绑定后使用的服务端 API 地址。 */
  readonly baseURL: string
  /** 个人凭据存储中的 Bot token 引用名称，不在共享配置中放 token。 */
  readonly tokenRef: string
}

/** 私聊的原路回复上下文，由适配器闭包或私有上下文仓储保存。 */
export interface WeixinReplyTarget {
  readonly userId: string
  /** 来自入站消息的上下文令牌；不作为模型输入或通用消息正文。 */
  readonly contextToken: string
  /** 入站时间戳，供动态判定原 contextToken 时效。 */
  readonly receivedAt?: number
}

/** 客户端归一化后的私聊文字，不表示微信后端原始 JSON 格式。 */
export interface WeixinTextMessage extends Pick<ChatMessage, 'senderId' | 'messageId' | 'text' | 'quotedText' | 'attachments'> {
  readonly quotedMessageId?: string
  readonly replyTarget: WeixinReplyTarget
  readonly incomingFiles?: readonly IncomingAttachment[]
  readonly incomingFilesFromQuote?: true
  readonly receivedAt?: number
  readonly expiresAt?: number
}

/**
 * 实际客户端在内部处理鉴权、轮询游标、重连和平台响应校验。
 * 支持私聊文字和可选的文件收发。
 */
export interface WeixinClient {
  /** 持续接收入站消息；取消后停止接收，并等待在途回调结束。 */
  listen(
    receive: (message: WeixinTextMessage) => Promise<void>,
    signal: AbortSignal,
    ready?: () => void
  ): Promise<void>

  /** 使用原目标和 contextToken 回复。可选返回服务端消息 ID，用于引用展开。 */
  sendText(target: WeixinReplyTarget, text: string, signal: AbortSignal): Promise<string | void>
  sendFile?(target: WeixinReplyTarget, file: FileTransfer, signal: AbortSignal): Promise<void>
  /** 由实际协议客户端校验恢复上下文；可用时启用持久化恢复。 */
  canReply?(target: WeixinReplyTarget, signal: AbortSignal): boolean | Promise<boolean>
  /** 可选输入态提示，返回幂等取消函数。 */
  startTyping?(target: WeixinReplyTarget, signal: AbortSignal): () => void
}

/**
 * 保留原工厂签名；第三个参数可通过具体工厂传入恢复配置。
 *
 * 适配器将客户端消息转换为 Delivery：
 * platform 固定为 weixin，botId 来自 config，chatType 固定为 direct，
 * chatId 使用原回复目标的 userId，并保留原始 senderId 和 messageId。
 * reply 闭包通过 client.sendText 携带原回复上下文发送结果。
 */
export type CreateWeixinAdapter = (config: WeixinConfig, client: WeixinClient) => ChannelAdapter
