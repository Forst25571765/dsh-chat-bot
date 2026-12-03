/** 只有这里明确构造的消息可以直接展示给聊天用户。 */
export class BotError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = 'BotError';
    }
}
export function publicError(error) {
    return error instanceof BotError ? error.message : '处理失败，请检查 DSH 的模型、工作区配置及运行状态。';
}
