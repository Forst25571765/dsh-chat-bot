import type { ReplyContent } from '../contracts.js';
export type CommandAccess = 'user' | 'admin';
export interface CommandReply extends ReplyContent {
    readonly historyScope?: 'all' | 'own_bot';
}
export interface CommandDefinition<Context = unknown> {
    readonly id: string;
    readonly name: string;
    readonly aliases?: readonly string[];
    readonly description: string;
    readonly usage?: string;
    /** user 允许已通过渠道准入的普通用户；缺省仅管理员。 */
    readonly access?: CommandAccess;
    readonly permissions?: readonly string[];
    readonly execution: 'serial' | 'control' | 'idle';
    execute(context: Context): string | CommandReply | Promise<string | CommandReply>;
}
export type CommandPolicy = Pick<CommandDefinition, 'id' | 'access' | 'permissions'>;
export type ParsedCommand<Context> = {
    readonly kind: 'text';
    readonly text: string;
} | {
    readonly kind: 'command';
    readonly name: string;
    readonly args: string;
    readonly command?: CommandDefinition<Context>;
};
/** 解析、帮助和调度使用同一份注册信息。启动后冻结以保持队列语义稳定。 */
export declare class CommandRegistry<Context = unknown> {
    private readonly definitions;
    private readonly names;
    private sealed;
    readonly prefixes: readonly string[];
    constructor(prefixes?: readonly string[]);
    register(definition: CommandDefinition<Context>): () => void;
    seal(): void;
    get(id: string): CommandDefinition<Context> | undefined;
    list(): readonly CommandDefinition<Context>[];
    parse(input: string): ParsedCommand<Context>;
    render(id: string, args?: string): string;
    help(allowed?: (permissions: readonly string[], command: CommandDefinition<Context>) => boolean): string;
}
