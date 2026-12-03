import { CommandRegistry, type CommandDefinition } from '../core/commands/registry.js';
import type { CommandContext } from '../core/commands/types.js';
export declare function createCommandRegistry(options?: {
    prefixes?: readonly string[];
    memory?: boolean;
    disabled?: readonly string[];
    names?: Readonly<Record<string, string>>;
    aliases?: Readonly<Record<string, readonly string[]>>;
    commands?: readonly CommandDefinition<CommandContext>[];
}): CommandRegistry<CommandContext>;
