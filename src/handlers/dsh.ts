import { BotApplication } from '../core/application.js'
import type { BotApplicationOptions } from '../core/application.js'
import { AuthorizationService } from '../core/authorization.js'
import type { LegacyBotConfig } from '../core/config.js'
import type { ChatMessage, MessageHandler } from '../core/contracts.js'
import { createCommandRegistry } from '../commands/index.js'
import { qqReplyPolicy } from '../channels/qq/reply.js'

interface Options extends Omit<BotApplicationOptions, 'auth' | 'replies' | 'commands' | 'config'> {
  readonly botId: string
  readonly config: LegacyBotConfig
  readonly commands?: BotApplicationOptions['commands']
}

/** 旧 QQ 处理器兼容门面；平台无关的应用位于 core/application。 */
export class DshConversation extends BotApplication {
  constructor(options: Options) {
    const auth = new AuthorizationService(options.config.id ?? 'default', () => options.config.channels ?? [{
      platform: 'qq', accountId: options.botId, allowedUserIds: options.config.allowedUserIds,
      allowedGroupIds: options.config.allowedGroupIds, adminUserIds: options.config.adminUserIds,
      groupSessionMode: options.config.groupSessionMode,
      ownerUserId: options.config.ownerUserId,
    }], () => options.config.history?.grants ?? [])
    const commands = options.commands ?? createCommandRegistry({ ...options.config.commands, prefixes: options.config.commandPrefixes, memory: options.config.memory?.enabled })
    super({ ...options, auth, commands, replies: { policy: () => qqReplyPolicy(options.config.replyTtlMs) } })
  }
}

const defaultCommands = createCommandRegistry()
export function isControlMessage(message: ChatMessage): boolean {
  const parsed = defaultCommands.parse(message.text)
  return parsed.kind === 'command' && parsed.command?.execution !== 'serial'
}
export function createDshHandler(options: Options): MessageHandler { return new DshConversation(options).handler }
