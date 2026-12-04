import { CommandRegistry, type CommandAccess, type CommandDefinition } from '../core/commands/registry.js';
import type { CommandContext } from '../core/commands/types.js';
export declare function createCommandRegistry(options?: {
    prefixes?: readonly string[];
    memory?: boolean;
    disabled?: readonly string[];
    names?: Readonly<Record<string, string>>;
    aliases?: Readonly<Record<string, readonly string[]>>;
    access?: Readonly<Record<string, CommandAccess>>;
    commands?: readonly CommandDefinition<CommandContext>[];
}): CommandRegistry<CommandContext>;
