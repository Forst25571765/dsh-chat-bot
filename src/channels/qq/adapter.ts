import type { QQBotEventMap, QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs'
import type { ChannelAdapter, Delivery, ReplyAddress, ReplyReceipt } from '../../core/contracts.js'
import { BotError } from '../../core/errors.js'
import { errorLabel, type Log } from '../../core/ports/logging.js'
import { qqReplyPolicy } from './reply.js'
import type { QqClient } from './types.js'
import { qqDocuments } from './documents.js'
import { buffer } from 'node:stream/consumers'

export class QqAdapter implements ChannelAdapter {
  readonly sendFiles?: ChannelAdapter['sendFiles']
  get identity() { return { platform: 'qq', accountId: this.botId } }
  constructor(
    private readonly botId: string,
    private readonly client: QqClient,
    private readonly log: Log,
    private readonly logIdentities = false,
    readonly replyPolicy = qqReplyPolicy(),
  ) {
    if (client.sendFile) this.sendFiles = async (address, files, signal) => {
      if (address.platform !== 'qq' || address.botId !== botId || address.chatType !== 'direct' || !address.chatId || !address.messageId) {
        throw new BotError('REPLY_MISMATCH', '文件仅能回复到原 QQ 私聊。')
      }
      for (const transfer of files) {
        const data = await buffer(await transfer.open(signal))
        await transfer.validate?.(signal)
        signal.throwIfAborted()
        const result = await client.sendFile!({ scope: 'c2c', targetId: address.chatId, msgId: address.messageId },
          { buffer: data }, { fileName: transfer.file.name })
        if (!result.message) throw new BotError('FILE_SEND_UNKNOWN', 'QQ 未返回文件消息回执，请检查原私聊。')
      }
    }
  }

  private async send(target: QQBotInboundMessage['replyTarget'], text: string): Promise<ReplyReceipt> {
    const response = await this.client.sendText(target, text)
    const referenceIds: string[] = []
    if (response?.ext_info?.ref_idx) referenceIds.push('idx:' + response.ext_info.ref_idx)
    if (response?.id) referenceIds.push('id:' + response.id)
    return { referenceIds }
  }

  restore(address: ReplyAddress): Delivery['reply'] {
    if (address.platform !== 'qq' || address.botId !== this.botId || !address.chatId || !address.messageId
      || !['direct', 'group'].includes(address.chatType)) {
      throw new BotError('REPLY_MISMATCH', '回复地址不属于当前机器人。')
    }
    const target = { scope: address.chatType === 'direct' ? 'c2c' as const : 'group' as const,
      targetId: address.chatId, msgId: address.messageId }
    return text => this.send(target, text)
  }

  async listen(receive: (delivery: Delivery) => Promise<void>, signal: AbortSignal, ready?: () => void): Promise<void> {
    if (signal.aborted) return
    const pending = new Set<Promise<void>>()
    let accepting = true
    const onReady = () => { this.log.info('QQ 机器人已就绪，正在监听消息。'); ready?.() }
    const onError = (error: Error) => this.log.warn('QQ 连接异常：' + errorLabel(error))
    const onMessage: QQBotEventMap['message'] = async (_context, event) => {
      if (!accepting || signal.aborted) return
      const delivery = this.toDelivery(event)
      if (!delivery) return
      if (this.logIdentities) {
        const { botId, chatType, chatId, senderId } = delivery.message
        this.log.info('QQ 授权标识：' + JSON.stringify({ botId, chatType, chatId, senderId }))
      }
      const task = receive(delivery)
      pending.add(task)
      try {
        await task
      } catch (error) {
        this.log.error('QQ 消息处理或回复失败：' + errorLabel(error))
      } finally {
        pending.delete(task)
      }
    }
    this.client.on('ready', onReady)
    this.client.on('error', onError)
    this.client.on('message', onMessage)
    try {
      await this.client.start(signal)
    } finally {
      accepting = false
      this.client.off('ready', onReady)
      this.client.off('error', onError)
      this.client.off('message', onMessage)
      await Promise.allSettled(pending)
    }
  }

  private toDelivery(event: QQBotInboundMessage): Delivery | undefined {
    if (event.author?.isBot) return undefined
    const target = event.replyTarget
    const direct = event.rawEventType === 'C2C_MESSAGE_CREATE' && event.kind === 'c2c'
    const mentioned = event.rawEventType === 'GROUP_AT_MESSAGE_CREATE' && event.kind === 'group'
    if ((!direct && !mentioned) || !target || target.scope !== event.kind) return
    let text = event.content?.trim() ?? ''
    const attachments = qqDocuments(event)
    const reference = event.raw?.message_reference
    const quotedId = reference && typeof reference === 'object' && 'message_id' in reference && typeof reference.message_id === 'string'
      ? reference.message_id : undefined
    const quotedReplyId = event.refMsgIdx ? 'idx:' + event.refMsgIdx : quotedId ? 'id:' + quotedId : undefined
    if (mentioned) {
      const mention = /^<@!?([^>]+)>\s*/u.exec(text)
      if (mention && (mention[1] === this.botId || event.mentions?.some(user => user.is_you &&
        [user.id, user.member_openid, user.user_openid].includes(mention[1])))) text = text.slice(mention[0].length)
    }
    if ((!text && !attachments.length) || !event.senderId || !event.messageId || !target.targetId) return
    // SDK 将原事件的 messageId 作为 msgId 用于被动回复，保留完整的回复地址。
    const replyTarget = { ...target, msgId: target.msgId || event.messageId }
    const timestamp = Date.parse(event.timestamp)
    return {
      ...(attachments.length ? { incomingFiles: attachments } : {}),
      ...(attachments.length && !event.attachments?.length ? { incomingFilesFromQuote: true } : {}),
      replyAddress: {
        platform: 'qq', botId: this.botId, chatType: direct ? 'direct' : 'group', chatId: target.targetId,
        messageId: replyTarget.msgId, receivedAt: Number.isFinite(timestamp) ? Math.min(timestamp, Date.now()) : Date.now(),
      },
      message: {
        platform: 'qq', botId: this.botId, chatType: direct ? 'direct' : 'group',
        chatId: target.targetId, senderId: event.senderId, messageId: event.messageId, text,
        ...(quotedReplyId ? { quotedReplyId } : {}),
        ...(event.msgIdx ? { messageIndex: event.msgIdx } : {}),
      },
      reply: answer => this.send(replyTarget, answer)
    }
  }
}
