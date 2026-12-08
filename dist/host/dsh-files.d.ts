import type { BackendSession, SubmitTaskRequest, TaskRef } from '../core/ports/backend.js';
import type { FileDescriptor, FileRef, FileScope } from '../core/ports/files.js';
import type { FileService } from '../core/services/files.js';
export declare const attachmentReadTool = "read_attachment";
type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp';
type HostImagePart = {
    type: 'image';
    mediaType: ImageMediaType;
    data: string;
    name: string;
};
export type HostPromptPart = {
    type: 'text';
    text: string;
} | HostImagePart;
/** 可选的宿主文件桥。实现负责暂存/提取输入、登记生成文件及清理临时资源。
 * 按 requestId 幂等；模型输出的任意路径/URL 不能直接登记为可下载文件。
 * 只处理已授权的托管文件，输出须登记到同一任务、聊天和用户的 FileStore。
 */
export interface DshFileBridge {
    readonly acceptedMediaTypes?: readonly string[];
    readonly readOnDemand?: true;
    /** 将 QQ 私聊中获准的图片交给宿主原生图片输入。 */
    readonly nativeImages?: true;
    prepareInputs?(request: {
        readonly session: BackendSession;
        readonly requestId: string;
        readonly files: readonly FileDescriptor[];
    }, signal: AbortSignal): Promise<readonly {
        readonly type: 'text';
        readonly text: string;
    }[]>;
    collectOutputs?(request: {
        readonly task: TaskRef;
        readonly scope: FileScope;
    }, signal: AbortSignal): Promise<readonly FileRef[]>;
}
export declare const attachmentReadBridge: DshFileBridge;
export declare function readPromptImages(request: SubmitTaskRequest, reader: Pick<FileService, 'open'> | undefined, signal: AbortSignal): Promise<HostImagePart[]>;
export {};
