import { createHash } from 'node:crypto'
import type { ChannelAdapter, Delivery, ReplyAddress, ReplyPolicy } from '../../core/contracts.js'
import type { ReplyContextRepository } from '../../core/ports/repositories.js'
import { errorLabel, type Log } from '../../core/ports/logging.js'
import { BotError } from '../../core/errors.js'
import { weixinReplyPolicy } from './reply.js'
import type { WeixinClient, WeixinConfig, WeixinReplyTarget, WeixinTextMessage } from './types.js'

export interface WeixinAdapterOptions {
  readonly contexts?: ReplyContextRepository
  readonly recoveryTtlMs?: number
  readonly log?: Log
}

export class WeixinAdapter implements ChannelAdapter {
  readonly identity
  readonly sendFiles?: ChannelAdapter['sendFiles']
  readonly replyPolicy: ReplyPolicy
  readonly canReply?: (address: ReplyAddress, signal: AbortSignal) => boolean | Promise<boolean>
  readonly restore?: (address: ReplyAddress) => Delivery['reply']
  private signal: AbortSignal = AbortSignal.abort()

  constructor(private readonly config: WeixinConfig, private readonly client: WeixinClient, private readonly options: WeixinAdapterOptions = {}) {
    if (!config.botId || !config.baseURL || !config.tokenRef || (options.recoveryTtlMs !== undefined
      && (!Number.isSafeInteger(options.recoveryTtlMs) || options.recoveryTtlMs <= 0))) throw new BotError('WEIXIN_CONFIG', '微信账号、地址、凭据引用或回复预算不合法。')
    this.identity = { platform: 'weixin', accountId: config.botId }
    const dynamicLiveness = Boolean(client.canReply)
    this.replyPolicy = weixinReplyPolicy(dynamicLiveness ? undefined : options.recoveryTtlMs)
    if (options.contexts && (options.recoveryTtlMs !== undefined || client.canReply)) {
      if (client.sendFile) this.sendFiles = async (address, files, signal) => {
        for (const file of files) {
          signal.throwIfAborted()
          const { target, expired } = this.resolveStoredTarget(address, dynamicLiveness)
          if (expired || (client.canReply && !await client.canReply(target, signal))) {
            throw new BotError('REPLY_EXPIRED', '微信文件回复已过期，请在原私聊重新取回。')
          }
          await client.sendFile!(target, file, signal)
        }
      }
      this.canReply = async (address, signal) => {
        signal.throwIfAborted()
        const { target, expired } = this.resolveStoredTarget(address, dynamicLiveness)
        if (expired) return false
        return client.canReply ? Boolean(await client.canReply(target, signal)) : true
      }
      this.restore = address => async text => {
        const { target, expired } = this.resolveStoredTarget(address, dynamicLiveness)
        if (expired) throw new BotError('REPLY_EXPIRED', '微信回复上下文已过期，请在原聊天重新取回结果。')
        if (client.canReply && !await client.canReply(target, this.signal)) {
          throw new BotError('REPLY_EXPIRED', '微信客户端拒绝恢复该回复上下文。')
        }
        return this.sendText(target, text, this.signal)
      }
    }
  }

  private async sendText(target: WeixinReplyTarget, value: string, signal: AbortSignal) {
    const id = await this.client.sendText(target, value, signal)
    if (typeof id === 'string' && id) return { referenceIds: ['id:' + id] }
  }

  private resolveStoredTarget(address: ReplyAddress, dynamicLiveness: boolean): { readonly target: WeixinReplyTarget; readonly expired: boolean } {
    if (address.platform !== 'weixin' || address.botId !== this.config.botId || address.chatType !== 'direct'
      || address.version !== 1 || !address.contextRef) {
      throw new BotError('REPLY_MISMATCH', '回复地址不属于当前微信账号。')
    }
    const stored = this.options.contexts!.getReplyContext(address.contextRef)
    if (!stored || stored.platform !== 'weixin' || stored.accountId !== this.config.botId || stored.chatId !== address.chatId
      || stored.messageId !== address.messageId || stored.receivedAt !== address.receivedAt) {
      throw new BotError('REPLY_MISMATCH', '微信回复上下文缺失或归属不一致。')
    }
    const deadline = stored.expiresAt ?? (dynamicLiveness || this.options.recoveryTtlMs === undefined
      ? undefined : stored.receivedAt + this.options.recoveryTtlMs)
    const expired = deadline !== undefined && Date.now() >= deadline
    const parsed = JSON.parse(stored.data) as WeixinReplyTarget
    if (parsed.userId !== stored.chatId || !parsed.contextToken) throw new BotError('REPLY_MISMATCH', '微信回复目标不合法。')
    return { target: { ...parsed, receivedAt: parsed.receivedAt ?? stored.receivedAt }, expired }
  }

  private startTypingSafely(target: WeixinReplyTarget, signal: AbortSignal): () => void {
    if (!this.client.startTyping) return () => {}
    try { return this.client.startTyping(target, signal) }
    catch { return () => {} }
  }

  async listen(receive: (delivery: Delivery) => Promise<void>, signal: AbortSignal, ready?: () => void): Promise<void> {
    if (signal.aborted) return
    this.signal = signal
    let accepting = true
    let notified = false
    const pending = new Set<Promise<void>>()
    const activeStops = new Set<() => void>()
    const notify = () => { notified = true; ready?.() }
    try {
      await this.client.listen(async event => {
        if (!accepting || signal.aborted) return
        const prepared = this.delivery(event, signal)
        if (!prepared) return
        if (!notified) notify()
        const stopTyping = this.startTypingSafely(prepared.target, signal)
        activeStops.add(stopTyping)
        const delivery: Delivery = {
          ...prepared.delivery,
          reply: async value => {
            stopTyping()
            return prepared.delivery.reply(value)
          },
        }
        const operation = Promise.resolve().then(() => receive(delivery))
        pending.add(operation)
        void operation.catch(error => this.options.log?.error('微信消息处理失败：' + errorLabel(error)))
          .finally(() => {
            stopTyping()
            activeStops.delete(stopTyping)
            pending.delete(operation)
          })
      }, signal, notify)
    } finally {
      accepting = false
      for (const stop of [...activeStops]) stop()
      await Promise.allSettled(pending)
    }
  }

  private delivery(event: WeixinTextMessage, signal: AbortSignal): { readonly delivery: Delivery; readonly target: WeixinReplyTarget } | undefined {
    const text = event.text?.trim()
    const quotedText = event.quotedText?.trim()
    if ((!text && !quotedText && !event.attachments?.length && !event.incomingFiles?.length) || !event.messageId || !event.senderId || event.senderId !== event.replyTarget?.userId || !event.replyTarget.contextToken) return
    if (event.receivedAt !== undefined && (!Number.isFinite(event.receivedAt) || event.receivedAt < 0)) return
    const receivedAt = Math.min(event.receivedAt ?? Date.now(), Date.now())
    const localDeadline = this.client.canReply || this.options.recoveryTtlMs === undefined ? undefined : receivedAt + this.options.recoveryTtlMs
    if (event.expiresAt !== undefined && (!Number.isFinite(event.expiresAt) || event.expiresAt <= receivedAt)) return
    const expiresAt = event.expiresAt === undefined ? localDeadline : localDeadline === undefined ? event.expiresAt : Math.min(event.expiresAt, localDeadline)
    const target: WeixinReplyTarget = { ...event.replyTarget, receivedAt: event.replyTarget.receivedAt ?? receivedAt }
    const contextRef = this.restore ? 'weixin-' + createHash('sha256').update(JSON.stringify([this.config.botId, target.userId, event.messageId])).digest('hex') : undefined
    if (contextRef) this.options.contexts!.putReplyContext({ id: contextRef, platform: 'weixin', accountId: this.config.botId,
      chatId: target.userId, messageId: event.messageId, receivedAt, expiresAt, data: JSON.stringify(target) })
    const replyAddress: ReplyAddress = { platform: 'weixin', botId: this.config.botId, chatType: 'direct', chatId: target.userId,
      messageId: event.messageId, receivedAt, expiresAt, version: 1, contextRef }
    return {
      target,
      delivery: {
        ...(event.incomingFiles?.length ? { incomingFiles: event.incomingFiles } : {}),
        ...(event.incomingFilesFromQuote ? { incomingFilesFromQuote: true } : {}),
        message: { platform: 'weixin', botId: this.config.botId, chatType: 'direct', chatId: target.userId,
          senderId: event.senderId, messageId: event.messageId, text: text ?? '',
          ...(quotedText ? { quotedText } : {}),
          ...(event.quotedMessageId ? { quotedReplyId: 'id:' + event.quotedMessageId } : {}),
          ...(event.attachments?.length ? { attachments: event.attachments.map(file => ({ id: file.id })) } : {}) },
        replyAddress,
        reply: value => this.sendText(target, value, signal),
      },
    }
  }
}

export function createWeixinAdapter(config: WeixinConfig, client: WeixinClient, options?: WeixinAdapterOptions): WeixinAdapter {
  return new WeixinAdapter(config, client, options)
}
