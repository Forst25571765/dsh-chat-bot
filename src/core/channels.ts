import type { ChannelAdapter, ChatMessage, ReplyAddress, ReplyPolicy } from './contracts.js'
import type { ChannelBinding, ReplyPolicyProvider } from './ports/channel.js'
import { BotError } from './errors.js'
import type { FileTransfer } from './ports/files.js'

const plainText: ReplyPolicy = { format: text => text }
const key = (platform: string, accountId: string) => JSON.stringify([platform, accountId])

/** 一个逻辑 Bot 的渠道目录；恢复依据原账号分派，不选择“最新在线渠道”。 */
export class ChannelRegistry implements ReplyPolicyProvider, ChannelAdapter {
  private readonly entries = new Map<string, ChannelBinding>()
  private readonly online = new Set<string>()

  constructor(bindings: readonly ChannelBinding[]) {
    for (const binding of bindings) {
      const id = key(binding.platform, binding.accountId)
      if (!binding.platform || !binding.accountId || this.entries.has(id)
        || !Array.isArray(binding.authorization.allowedUserIds) || !Array.isArray(binding.authorization.allowedGroupIds)
        || binding.authorization.platform !== binding.platform || binding.authorization.accountId !== binding.accountId
        || (binding.adapter.identity && (binding.adapter.identity.platform !== binding.platform || binding.adapter.identity.accountId !== binding.accountId))) {
        throw new BotError('CHANNEL_CONFIG', '渠道账号重复或与适配器、授权配置不一致。')
      }
      this.entries.set(id, binding)
    }
  }

  bindings(): readonly ChannelBinding[] { return [...this.entries.values()] }
  policies() { return this.bindings().map(binding => binding.authorization) }
  ready(platform: string, accountId: string): void { this.online.add(key(platform, accountId)) }
  disconnected(platform: string, accountId: string): void { this.online.delete(key(platform, accountId)) }
  private entry(message: Pick<ChatMessage, 'platform' | 'botId'>) { return this.entries.get(key(message.platform, message.botId)) }
  policy(message: Pick<ChatMessage, 'platform' | 'botId'>): ReplyPolicy { return this.entry(message)?.adapter.replyPolicy ?? plainText }
  available(message: Pick<ChatMessage, 'platform' | 'botId'>): boolean { return this.online.has(key(message.platform, message.botId)) }
  recoverable(message: Pick<ChatMessage, 'platform' | 'botId'>): boolean { return Boolean(this.entry(message)?.adapter.restore) }
  canReply(address: ReplyAddress, signal: AbortSignal): boolean | Promise<boolean> {
    const entry = this.entry(address)
    return entry?.adapter.canReply ? entry.adapter.canReply(address, signal) : true
  }
  canSendFiles(message: Pick<ChatMessage, 'platform' | 'botId'>): boolean { return Boolean(this.entry(message)?.adapter.sendFiles) }

  async sendFiles(address: ReplyAddress, files: readonly FileTransfer[], signal: AbortSignal): Promise<void> {
    const entry = this.entry(address)
    if (!entry || !this.available(address) || !entry.adapter.sendFiles) throw new BotError('FILE_OUTPUT_UNAVAILABLE', '原渠道账号尚未接入文件发送。')
    await entry.adapter.sendFiles(address, files, signal)
  }

  restore(address: ReplyAddress) {
    return async (text: string) => {
      const entry = this.entry(address)
      if (!entry || !this.available(address) || !entry.adapter.restore) throw new BotError('REPLY_UNAVAILABLE', '原渠道账号尚未就绪或不支持回复恢复。')
      return entry.adapter.restore(address)(text)
    }
  }

  async listen(): Promise<void> { throw new BotError('CHANNEL_REGISTRY', '请分别监听已注册的渠道实例。') }
}
