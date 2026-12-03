import type { AuthorizedContext, ChannelAccessPolicy, ChannelIdentity, ChatMessage } from './contracts.js'
import type { TaskRecord } from './ports/repositories.js'
import { BotError } from './errors.js'

export const basicPermissions = Object.freeze(['help.read', 'chat.submit', 'session.reset', 'task.read', 'task.stop',
  'interaction.answer', 'memory.read', 'memory.write', 'memory.delete'] as const)

/** 来源账号与业务操作分开校验；策略每次读取，撤权立即作用于恢复发送。 */
export class AuthorizationService {
  constructor(readonly botId: string, private readonly policies: () => readonly ChannelAccessPolicy[]) {}

  identities(): readonly ChannelIdentity[] { return this.policies().map(policy => ({ platform: policy.platform, accountId: policy.accountId })) }

  policy(message: ChatMessage): ChannelAccessPolicy | undefined {
    return this.policies().find(policy => policy.platform === message.platform && policy.accountId === message.botId)
  }

  authorize(message: ChatMessage, source?: ChannelIdentity): AuthorizedContext {
    if (source && (source.platform !== message.platform || source.accountId !== message.botId)) {
      throw new BotError('CHANNEL_MISMATCH', '消息来源与注册渠道账号不一致。')
    }
    const policy = this.policy(message)
    if (!policy || policy.enabled === false || !policy.allowedUserIds.includes(message.senderId)
      || (message.chatType === 'group' && !policy.allowedGroupIds.includes(message.chatId))) {
      throw new BotError('ACCESS_DENIED', '当前账号或群聊尚未获准使用此机器人。')
    }
    return { principal: { botId: this.botId, platform: message.platform, accountId: message.botId, senderId: message.senderId },
      message, administrator: policy.adminUserIds?.includes(message.senderId) ?? false }
  }

  require(message: ChatMessage, permission: string, source?: ChannelIdentity): AuthorizedContext {
    const actor = this.authorize(message, source)
    const granted = this.policy(message)!.permissions ?? basicPermissions
    if (!granted.includes(permission)) throw new BotError('PERMISSION_DENIED', '当前账号没有执行该操作的权限。')
    return actor
  }

  allowed(message: ChatMessage, permissions: readonly string[] = []): boolean {
    try { this.authorize(message); for (const permission of permissions) this.require(message, permission); return true } catch { return false }
  }

  owns(task: TaskRecord, message: ChatMessage, routeKey: string): boolean {
    return task.routeKey === routeKey && task.message.platform === message.platform && task.message.botId === message.botId
      && task.message.chatType === message.chatType && task.message.chatId === message.chatId
      && task.message.senderId === message.senderId
  }
}
