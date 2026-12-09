import type { ChatMessage } from '../contracts.js';
import type { BotConfig } from '../config.js';
import type { AuthorizationService } from '../authorization.js';
import type { FileDescriptor, FileIngress, FileRef, FileScope, FileStore, FileTransfer, IncomingFile } from '../ports/files.js';
/** 文件授权在核心执行，平台负责字节传输，存储实现不决定业务受众。 */
export declare class FileService implements FileIngress {
    private readonly config;
    private readonly auth;
    private readonly store?;
    private readonly limits;
    constructor(config: BotConfig, auth: AuthorizationService, store?: FileStore | undefined);
    private storage;
    private scope;
    scopeFor(message: ChatMessage): FileScope;
    private metadata;
    private resolve;
    private owns;
    private canRead;
    inputs(message: ChatMessage, refs: readonly FileRef[], signal: AbortSignal): Promise<FileDescriptor[]>;
    outputs(message: ChatMessage, refs: readonly FileRef[], requestId: string, signal: AbortSignal): Promise<FileTransfer[]>;
    private read;
    open(message: ChatMessage, ref: FileRef, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>>;
    remove(message: ChatMessage, ref: FileRef, signal: AbortSignal): Promise<void>;
    receive(message: ChatMessage, file: IncomingFile, content: AsyncIterable<Uint8Array>, signal: AbortSignal): Promise<FileRef>;
}
