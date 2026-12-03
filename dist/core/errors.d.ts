/** 只有这里明确构造的消息可以直接展示给聊天用户。 */
export declare class BotError extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
export declare function publicError(error: unknown): string;
