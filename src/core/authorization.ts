import type { AuthorizedContext, ChannelAccessPolicy, ChannelIdentity, ChatMessage } from './contracts.js'
import type { TaskRecord } from './ports/repositories.js'
import { BotError } from './errors.js'
import type { CommandPolicy } from './commands/registry.js'
import type { HistoryGrant } from './config.js'
import type { BackendSession } from './ports/backend.js'

export const basicPermissions = Object.freeze(['help.read', 'chat.submit', 'session.reset', 'task.read', 'task.stop',
  'interaction.answer', 'memory.read', 'memory.write', 'memory.delete'] as const)
const workspacePermissions = new Set(['workspace.select', 'workspace.rename', 'workspace.summary', 'workspace.summary.native', 'workspace.edit'])
const ordinaryPermissions = new Set(['chat.submit', 'session.reset', 'task.read', 'memory.read', 'file.read', 'file.write'])
const messageScope = (message: ChatMessage) => JSON.stringify([message.platform, message.botId, message.chatType,
  message.chatId, message.threadId ?? '', message.senderId, message.messageId])

/** 来源账号与业务操作分开校验；管理员身份只来自渠道配置。 */
export class AuthorizationService {
  private commandScope?: { readonly key: string; readonly command: CommandPolicy }
  constructor(readonly botId: string, private readonly policies: () => readonly ChannelAccessPolicy[],
    private readonly historyGrants: () => readonly HistoryGrant[] = () => []) {}

  isOwner(message: ChatMessage): boolean {
    return Boolean(message.senderId && message.senderId === this.policy(message)?.ownerUserId)
  }

  isAdministrator(message: ChatMessage): boolean {
    const policy = this.policy(message)
    if (!policy) return false
    return message.senderId === policy.ownerUserId || (policy.adminUserIds?.includes(message.senderId) ?? false)
  }

  modeFor(message: ChatMessage): 'restricted' | 'operator' { return this.isAdministrator(message) ? 'operator' : 'restricted' }

  requireAdministrator(message: ChatMessage): AuthorizedContext {
    const actor = this.authorize(message)
    if (!actor.administrator) throw new BotError('ADMIN_REQUIRED', '该命令仅限 Bot 管理员，请使用已向普通用户开放的命令。')
    return actor
  }

  /** 命令声明的能力只授予本次调用，不改变用户角色或模型工具权限。 */
  forCommand(message: ChatMessage, command: CommandPolicy, source?: ChannelIdentity): AuthorizationService {
    this.authorize(message, source)
    const scoped = new AuthorizationService(this.botId, this.policies, this.historyGrants)
    scoped.commandScope = { key: messageScope(message), command: { id: command.id,
      access: command.access ?? 'admin', permissions: Object.freeze([...(command.permissions ?? [])]) } }
    scoped.authorize(message, source)
    for (const permission of command.permissions ?? []) scoped.require(message, permission, source)
    return scoped
  }

  commandAllowed(message: ChatMessage, command: CommandPolicy): boolean {
    try { this.forCommand(message, command); return true } catch { return false }
  }

  identities(): readonly ChannelIdentity[] { return this.policies().map(policy => ({ platform: policy.platform, accountId: policy.accountId })) }

  policy(message: Pick<ChatMessage, 'platform' | 'botId'>): ChannelAccessPolicy | undefined {
    return this.policies().find(policy => policy.platform === message.platform && policy.accountId === message.botId)
  }

  authorize(message: ChatMessage, source?: ChannelIdentity): AuthorizedContext {
    if (source && (source.platform !== message.platform || source.accountId !== message.botId)) {
      throw new BotError('CHANNEL_MISMATCH', '消息来源与注册渠道账号不一致。')
    }
    const policy = this.policy(message)
    const administrator = this.isAdministrator(message)
    if (!message.senderId || !message.chatId || !message.messageId || !policy || policy.enabled === false || (!policy.publicChat && !administrator && !policy.allowedUserIds.includes(message.senderId))
      || (message.chatType === 'group' && !policy.allowedGroupIds.includes(message.chatId))) {
      throw new BotError('ACCESS_DENIED', '当前账号或群聊尚未获准使用此机器人。')
    }
    if (this.commandScope) {
      if (this.commandScope.key !== messageScope(message)) throw new BotError('COMMAND_SCOPE', '命令授权仅适用于原用户在原聊天中的本次请求。')
      if (!administrator && this.commandScope.command.access !== 'user') throw new BotError('ADMIN_REQUIRED', '该命令仅限 Bot 管理员。')
    }
    return { principal: { botId: this.botId, platform: message.platform, accountId: message.botId, senderId: message.senderId },
      message, administrator }
  }

  require(message: ChatMessage, permission: string, source?: ChannelIdentity): AuthorizedContext {
    const actor = this.authorize(message, source)
    if (permission === 'owner.files') {
      if (!this.isOwner(message) || message.chatType !== 'direct') throw new BotError('OWNER_ONLY', '文件取回仅供主人私聊使用。')
      this.require(message, 'session.resume')
      this.require(message, 'file.read')
      this.require(message, 'file.send')
      return actor
    }
    if (permission === 'owner.permissions') {
      if (!this.isOwner(message) || message.chatType !== 'direct') throw new BotError('OWNER_ONLY', '权限策略调整仅供主人私聊使用。')
      const permissions = this.policy(message)!.permissions
      if (permissions && !permissions.includes('owner.permissions')) throw new BotError('PERMISSION_DENIED', '当前账号没有调整确认策略的权限。')
      return actor
    }
    if (workspacePermissions.has(permission)) {
      if (message.chatType !== 'direct' || !this.isOwner(message)) {
        throw new BotError('WORKSPACE_SCOPE', '此工作区功能仅供 Bot 主人在私聊中使用。')
      }
      const permissions = this.policy(message)!.permissions
      if (permissions && (!permissions.includes('workspace.select') || !permissions.includes(permission))) {
        throw new BotError('PERMISSION_DENIED', '当前账号没有执行该工作区操作的权限。')
      }
      return actor
    }
    if (permission === 'history.read' || permission === 'session.resume') {
      const permissions = this.policy(message)!.permissions
      const resume = permission === 'session.resume'
      const hasGrant = this.isOwner(message) || this.historyGrants().some(grant =>
        grant.platform === message.platform && grant.accountId === message.botId && grant.userId === message.senderId
        && (!resume || grant.resume === true))
      if (message.chatType !== 'direct' || !hasGrant
        || (permissions && (!permissions.includes('history.read') || (resume && !permissions.includes('session.resume'))))) {
        throw new BotError('HISTORY_ACCESS', '此功能仅在有相应授权的私聊中可用。')
      }
      return actor
    }
    const declared = this.commandScope?.command.permissions ?? []
    const granted = this.policy(message)!.permissions ?? (actor.administrator
      ? [...basicPermissions, 'file.read', 'file.write', 'file.send', 'file.delete', ...declared] : [...ordinaryPermissions, ...declared])
    if (!actor.administrator && !ordinaryPermissions.has(permission) && !declared.includes(permission)) throw new BotError('ADMIN_REQUIRED', '该操作仅限 Bot 管理员。')
    if (!granted.includes(permission)) throw new BotError('PERMISSION_DENIED', '当前账号没有执行该操作的权限。')
    return actor
  }

  allowed(message: ChatMessage, permissions: readonly string[] = []): boolean {
    try { this.authorize(message); for (const permission of permissions) this.require(message, permission); return true } catch { return false }
  }

  historyScope(message: ChatMessage): 'all' | 'own_bot' {
    this.require(message, 'history.read')
    return this.isOwner(message) ? 'all' : 'own_bot'
  }

  requireResumeAccess(message: ChatMessage, session: BackendSession): void {
    if (session.resumedBy === undefined) return
    this.require(message, 'session.resume')
    if (session.resumedBy !== message.senderId || (session.native && !this.isOwner(message))) {
      throw new BotError('HISTORY_ACCESS', '当前账号没有继续该会话的权限。')
    }
  }

  canContinue(message: ChatMessage, session: BackendSession): boolean {
    try { this.requireResumeAccess(message, session); return true } catch { return false }
  }

  owns(task: TaskRecord, message: ChatMessage, routeKey: string): boolean {
    return task.routeKey === routeKey && task.message.platform === message.platform && task.message.botId === message.botId
      && task.message.chatType === message.chatType && task.message.chatId === message.chatId
      && task.message.senderId === message.senderId && this.canContinue(message, task.session)
  }
}
