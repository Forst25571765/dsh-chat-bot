import type { FileStore, FileWriteRequest, StoredFile } from '../core/ports/files.js';
import type { BotStore } from './bot-store.js';
/** 原件和元数据一起发布。任务状态决定保留期，进程重启不会重算已度过的时间。 */
export declare class LocalFileStore implements FileStore {
    private readonly directory;
    private readonly tasks;
    private readonly now;
    constructor(directory: string, tasks: Pick<BotStore, 'attachmentUses'>, now?: () => number);
    private metadata;
    private expiresAt;
    private withExpiry;
    get(id: string, signal: AbortSignal): Promise<StoredFile | undefined>;
    put(request: FileWriteRequest, signal: AbortSignal): Promise<StoredFile>;
    open(id: string, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>>;
    delete(id: string, signal: AbortSignal): Promise<void>;
    sweep(removeStaging?: boolean): void;
}
