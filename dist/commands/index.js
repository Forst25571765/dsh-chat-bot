import { CommandRegistry } from '../core/commands/registry.js';
import { BotError } from '../core/errors.js';
import { registerSessionCommands } from './session.js';
import { registerTaskCommands } from './task.js';
import { registerInteractionCommands } from './interaction.js';
import { registerMemoryCommands } from './memory.js';
export function createCommandRegistry(options = {}) {
    const registry = new CommandRegistry(options.prefixes);
    registry.register({ id: 'help', name: 'help', aliases: ['session', 'topic'], description: '显示可用命令',
        permissions: ['help.read'], execution: 'control', execute: context => context.help() });
    registerSessionCommands(registry);
    registerTaskCommands(registry);
    registerInteractionCommands(registry);
    if (options.memory !== false)
        registerMemoryCommands(registry);
    const definitions = [...registry.list(), ...(options.commands ?? [])];
    for (const [id, access] of Object.entries(options.access ?? {})) {
        if (!definitions.some(command => command.id === id) || !['user', 'admin'].includes(access)) {
            throw new BotError('COMMAND_CONFIG', '命令访问配置须使用已注册的命令 ID 和 user/admin。');
        }
    }
    const selected = definitions.filter(command => !options.disabled?.includes(command.id));
    const result = new CommandRegistry(options.prefixes);
    for (const command of selected)
        result.register({ ...command, access: options.access?.[command.id] ?? command.access,
            name: options.names?.[command.id] ?? command.name, aliases: options.aliases?.[command.id] ?? command.aliases });
    return result;
}
