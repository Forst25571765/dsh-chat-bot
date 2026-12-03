import { createHash } from 'node:crypto'
import type { ChannelAdapter, Delivery, ReplyAddress, ReplyPolicy } from '../../core/contracts.js'
import type { ReplyContextRepository } from '../../core/ports/repositories.js'
import { errorLabel, type Log } from '../../core/ports/logging.js'
import { BotError } from '../../core/errors.js'
import type { WeixinClient, WeixinConfig, WeixinReplyTarget, WeixinTextMessage } from './types.js'

export interface WeixinAdapterOptions {
  readonly contexts?: ReplyContextRepository
  readonly recoveryTtlMs?: number
  readonly log?: Log
}

export class WeixinAdapter implements ChannelAdapter {
  readonly identity
  readonly replyPolicy: ReplyPolicy
  readonly restore?: (address: ReplyAddress) => (text: string) => Promise<void>
  private signal: AbortSignal = AbortSignal.abort()

  constructor(private readonly config: WeixinConfig, private readonly client: WeixinClient, private readonly options: WeixinAdapterOptions = {}) {
    if (!config.botId || !config.baseURL || !config.tokenRef || (options.recoveryTtlMs !== undefined
      && (!Number.isSafeInteger(options.recoveryTtlMs) || options.recoveryTtlMs <= 0))) throw new BotError('WEIXIN_CONFIG', '微信账号、地址、凭据引用或回复预算不合法。')
    this.identity = { platform: 'weixin', accountId: config.botId }
    this.replyPolicy = { format: text => text, ttlMs: options.recoveryTtlMs }
    if (options.contexts && (options.recoveryTtlMs !== undefined || client.canReply)) this.restore = address => async text => {
      if (address.platform !== 'weixin' || address.botId !== config.botId || address.chatType !== 'direct'
        || address.version !== 1 || !address.contextRef) throw new BotError('REPLY_MISMATCH', '回复地址不属于当前微信账号。')
      const stored = options.contexts!.getReplyContext(address.contextRef)
      if (!stored || stored.platform !== 'weixin' || stored.accountId !== config.botId || stored.chatId !== address.chatId
        || stored.messageId !== address.messageId || stored.receivedAt !== address.receivedAt) throw new BotError('REPLY_MISMATCH', '微信回复上下文缺失或归属不一致。')
      const deadline = stored.expiresAt ?? (options.recoveryTtlMs === undefined ? undefined : stored.receivedAt + options.recoveryTtlMs)
      if (deadline !== undefined && Date.now() >= deadline) throw new BotError('REPLY_EXPIRED', '微信回复上下文已过期，请在原聊天重新取回结果。')
      const target = JSON.parse(stored.data) as WeixinReplyTarget
      if (target.userId !== stored.chatId || !target.contextToken) throw new BotError('REPLY_MISMATCH', '微信回复目标不合法。')
      if (client.canReply && !await client.canReply(target, this.signal)) throw new BotError('REPLY_EXPIRED', '微信客户端拒绝恢复该回复上下文。')
      await client.sendText(target, text, this.signal)
    }
  }

  async listen(receive: (delivery: Delivery) => Promise<void>, signal: AbortSignal, ready?: () => void): Promise<void> {
    if (signal.aborted) return
    this.signal = signal
    let accepting = true
    let notified = false
    const pending = new Set<Promise<void>>()
    const notify = () => { notified = true; ready?.() }
    try {
      await this.client.listen(async event => {
        if (!accepting || signal.aborted) return
        const delivery = this.delivery(event, signal)
        if (!delivery) return
        if (!notified) notify()
        const operation = Promise.resolve().then(() => receive(delivery))
        pending.add(operation)
        void operation.catch(error => this.options.log?.error('微信消息处理失败：' + errorLabel(error)))
          .finally(() => pending.delete(operation))
      }, signal, notify)
    } finally { accepting = false; await Promise.allSettled(pending) }
  }

  private delivery(event: WeixinTextMessage, signal: AbortSignal): Delivery | undefined {
    const text = event.text?.trim()
    if ((!text && !event.attachments?.length) || !event.messageId || !event.senderId || event.senderId !== event.replyTarget?.userId || !event.replyTarget.contextToken) return
    if (event.receivedAt !== undefined && (!Number.isFinite(event.receivedAt) || event.receivedAt < 0)) return
    const receivedAt = Math.min(event.receivedAt ?? Date.now(), Date.now())
    const localDeadline = this.options.recoveryTtlMs === undefined ? undefined : receivedAt + this.options.recoveryTtlMs
    if (event.expiresAt !== undefined && (!Number.isFinite(event.expiresAt) || event.expiresAt <= receivedAt)) return
    const expiresAt = event.expiresAt === undefined ? localDeadline : localDeadline === undefined ? event.expiresAt : Math.min(event.expiresAt, localDeadline)
    const contextRef = this.restore ? 'weixin-' + createHash('sha256').update(JSON.stringify([this.config.botId, event.replyTarget.userId, event.messageId])).digest('hex') : undefined
    if (contextRef) this.options.contexts!.putReplyContext({ id: contextRef, platform: 'weixin', accountId: this.config.botId,
      chatId: event.replyTarget.userId, messageId: event.messageId, receivedAt, expiresAt, data: JSON.stringify(event.replyTarget) })
    const replyAddress: ReplyAddress = { platform: 'weixin', botId: this.config.botId, chatType: 'direct', chatId: event.replyTarget.userId,
      messageId: event.messageId, receivedAt, expiresAt, version: 1, contextRef }
    return { message: { platform: 'weixin', botId: this.config.botId, chatType: 'direct', chatId: event.replyTarget.userId,
      senderId: event.senderId, messageId: event.messageId, text: text ?? '', ...(event.attachments?.length ? { attachments: event.attachments.map(file => ({ id: file.id })) } : {}) }, replyAddress,
    reply: async value => { await this.client.sendText(event.replyTarget, value, signal) } }
  }
}

export function createWeixinAdapter(config: WeixinConfig, client: WeixinClient, options?: WeixinAdapterOptions): WeixinAdapter {
  return new WeixinAdapter(config, client, options)
}
