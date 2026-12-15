import type { CommandDefinition, CommandHelp } from './registry.js'
import type { CommandContext } from './types.js'
import type { ChatMessage } from '../contracts.js'
import type { ServiceDependencies } from '../services/context.js'

/** 命令入口通过授权后，再按实际允许的操作生成用法。执行时仍由对应服务鉴权。 */
export function describeCommand(command: CommandDefinition<CommandContext>, message: ChatMessage,
  { auth, config, gateway, replies }: Pick<ServiceDependencies, 'auth' | 'config' | 'gateway' | 'replies'>,
  memory: CommandContext['services']['memory']): CommandHelp | undefined {
  const nativeOwner = config.ownerNative && message.chatType === 'direct' && auth.isOwner(message)
  switch (command.id) {
    case 'session.new':
      if (!nativeOwner) return command
      if (!gateway.createNativeSession || !auth.allowed(message, ['session.resume'])) return
      return { ...command, description: '在当前工作区创建原生 DSH 会话' }
    case 'workspace.select': {
      const actions = ['list [页码]', 'use 工作区名或ID']
      if (gateway.renameWorkspace && auth.allowed(message, ['workspace.rename'])) actions.push('rename 新名称')
      if (auth.allowed(message, ['workspace.summary', 'task.read'])) actions.push('summary', 'history')
      return { ...command, usage: '[' + actions.join(' | ') + ']' }
    }
    case 'owner.files':
      return replies.canSendFiles?.(message) ? command : { ...command, usage: '[page 页码]', description: '查看文件列表' }
    case 'memory.remember': {
      const targets = memory.writableTargets(message)
      const local = targets.includes('personal') ? 'me' : targets.includes('chat') ? 'here' : undefined
      const shared = targets.some(target => target.startsWith('shared:'))
      if (!local && !shared) return
      const usage = local ? '[' + local + (shared ? ' | shared:空间ID' : '') + '] 内容' : 'shared:空间ID 内容'
      return { ...command, usage }
    }
    case 'memory.forget':
      return memory.writableTargets(message).length ? command : undefined
    case 'interaction.input':
      if (nativeOwner && auth.allowed(message, ['owner.files'])) return { ...command, description: '回答提问或确认工具操作' }
  }
  return command
}
