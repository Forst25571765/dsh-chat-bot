import { type Log } from './core/ports/logging.js';
import { type DshBotHost } from './runtime/create-bot.js';
export declare const name = "dsh-chat-bot";
export declare const inject: string[];
interface PluginContext extends DshBotHost {
    readonly logger: Log;
    get?(name: string): unknown;
    effect(setup: () => () => Promise<void>): unknown;
}
export declare function apply(ctx: PluginContext): void;
export {};
