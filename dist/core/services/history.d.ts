import type { CommandReply } from '../commands/registry.js';
import type { ChatMessage } from '../contracts.js';
import type { ServiceDependencies } from './context.js';
interface DateRange {
    readonly from: number;
    readonly until: number;
}
interface Choice {
    readonly sessionId: string;
    readonly range?: DateRange;
    readonly keyword?: string;
    readonly seq?: number;
}
export type HistoryChoices = Map<string, {
    readonly actor: string;
    readonly expiresAt: number;
    readonly items: readonly Choice[];
}>;
export declare class HistoryService {
    private readonly options;
    private readonly choices;
    constructor(options: ServiceDependencies, choices: HistoryChoices);
    private get repository();
    private get gateway();
    private targets;
    private inspect;
    private label;
    private remember;
    private choice;
    private extract;
    private renderMessage;
    query(message: ChatMessage, args: string, lifetime: AbortSignal): Promise<CommandReply>;
    resume(message: ChatMessage, requestId: string, id: string, lifetime: AbortSignal): Promise<CommandReply>;
}
export {};
