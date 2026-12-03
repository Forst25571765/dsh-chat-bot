import { CommandRegistry, type CommandDefinition } from '../core/commands/registry.js'
import type { CommandContext } from '../core/commands/types.js'
import { registerSessionCommands } from './session.js'
import { registerTaskCommands } from './task.js'
import { registerInteractionCommands } from './interaction.js'
import { registerMemoryCommands } from './memory.js'

export function createCommandRegistry(options: { prefixes?: readonly string[]; memory?: boolean;
  disabled?: readonly string[]; names?: Readonly<Record<string, string>>; aliases?: Readonly<Record<string, readonly string[]>>; commands?: readonly CommandDefinition<CommandContext>[] } = {}): CommandRegistry<CommandContext> {
  const registry = new CommandRegistry<CommandContext>(options.prefixes)
  registry.register({ id: 'help', name: 'help', aliases: ['session', 'topic'], description: '显示可用命令',
    permissions: ['help.read'], execution: 'control', execute: context => context.help() })
  registerSessionCommands(registry)
  registerTaskCommands(registry)
  registerInteractionCommands(registry)
  if (options.memory !== false) registerMemoryCommands(registry)
  const selected = [...registry.list(), ...(options.commands ?? [])].filter(command => !options.disabled?.includes(command.id))
  const result = new CommandRegistry<CommandContext>(options.prefixes)
  for (const command of selected) result.register({ ...command, name: options.names?.[command.id] ?? command.name, aliases: options.aliases?.[command.id] ?? command.aliases })
  return result
}
