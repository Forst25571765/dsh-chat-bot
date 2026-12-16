import { CommandRegistry, type CommandAccess, type CommandDefinition } from '../core/commands/registry.js'
import type { CommandContext } from '../core/commands/types.js'
import { BotError } from '../core/errors.js'
import { registerSessionCommands } from './session.js'
import { registerTaskCommands } from './task.js'
import { registerInteractionCommands } from './interaction.js'
import { registerMemoryCommands } from './memory.js'

export function createCommandRegistry(options: { prefixes?: readonly string[]; memory?: boolean; ownerNative?: boolean;
  disabled?: readonly string[]; names?: Readonly<Record<string, string>>; aliases?: Readonly<Record<string, readonly string[]>>;
  access?: Readonly<Record<string, CommandAccess>>; commands?: readonly CommandDefinition<CommandContext>[] } = {}): CommandRegistry<CommandContext> {
  const registry = new CommandRegistry<CommandContext>(options.prefixes)
  registry.register({ id: 'help', name: 'help', section: '帮助', access: 'user', aliases: ['session', 'topic'], description: '显示可用命令',
    permissions: ['help.read'], execution: 'control', execute: context => context.help() })
  registerSessionCommands(registry)
  if (options.ownerNative) {
    registry.register({ id: 'owner.files', name: 'files', section: '文件管理', aliases: ['file'], description: '查看和取回原件及结果',
      usage: '[短码 | page 页码]', permissions: ['owner.files'], execution: 'serial',
      execute: ({ services, message, args, signal }) => services.ownerFiles.command(message, args, signal) })
    registry.register({ id: 'owner.permissions', name: 'permissions', section: '任务交互', aliases: ['permission'],
      description: '调整原生文件工具确认策略', usage: '[strict | bypass | reset | global <strict|bypass>]',
      permissions: ['owner.permissions'], execution: 'control',
      execute: ({ services, message, args }) => services.permissions.command(message, args) })
  }
  registerTaskCommands(registry)
  registerInteractionCommands(registry)
  if (options.memory !== false) registerMemoryCommands(registry)
  const definitions = [...registry.list(), ...(options.commands ?? [])]
  for (const [id, access] of Object.entries(options.access ?? {})) {
    if (!definitions.some(command => command.id === id) || !['user', 'admin'].includes(access)) {
      throw new BotError('COMMAND_CONFIG', '命令访问配置须使用已注册的命令 ID 和 user/admin。')
    }
  }
  const selected = definitions.filter(command => !options.disabled?.includes(command.id))
  const result = new CommandRegistry<CommandContext>(options.prefixes)
  for (const command of selected) result.register({ ...command, access: options.access?.[command.id] ?? command.access,
    name: options.names?.[command.id] ?? command.name, aliases: options.aliases?.[command.id] ?? command.aliases })
  return result
}
