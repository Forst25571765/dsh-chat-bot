import type { BackendSession, TaskRef } from '../core/ports/backend.js';
import type { FileDescriptor, FileRef, FileScope } from '../core/ports/files.js';
export declare const attachmentReadTool = "read_attachment";
export type DshPromptPart = {
    readonly type: 'text';
    readonly text: string;
} | {
    readonly type: 'file';
    readonly receiptId: string;
};
export declare function attachmentError(error: unknown, filename?: string): BotError | undefined;
/** 可选的宿主文件桥。实现负责暂存/提取输入、登记生成文件及清理临时资源。
 * 按 requestId 幂等；模型输出的任意路径/URL 不能直接登记为可下载文件。
 * 只处理已授权的托管文件，输出须登记到同一任务、聊天和用户的 FileStore。
 */
export interface DshFileBridge {
    readonly acceptedMediaTypes?: readonly string[];
    readonly readOnDemand?: true;
    /** 使用同步检查，避免过期原件在登记活跃任务时重新获得有效期。 */
    validateInputs?(files: readonly FileDescriptor[]): void;
    prepareInputs?(request: {
        readonly session: BackendSession;
        readonly requestId: string;
        readonly message: ChatMessage;
        readonly files: readonly FileDescriptor[];
        readonly includeNative: boolean;
    }, signal: AbortSignal): Promise<readonly DshPromptPart[]>;
    collectOutputs?(request: {
        readonly task: TaskRef;
        readonly scope: FileScope;
    }, signal: AbortSignal): Promise<readonly FileRef[]>;
}
export declare const attachmentReadBridge: DshFileBridge;
import type { ChatMessage } from '../core/contracts.js';
import { BotError } from '../core/errors.js';
