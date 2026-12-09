import type { FileDescriptor } from '../core/ports/files.js';
import type { FileService } from '../core/services/files.js';
import type { LocalFileStore } from '../storage/file-store.js';
import { type DshFileBridge, type DshPromptPart } from './dsh-files.js';
interface NativeFileRef {
    attachmentId: string;
    bytes: number;
    name?: string;
}
interface NativeImageRef extends NativeFileRef {
    mediaType: string;
    width: number;
    height: number;
}
interface NativeImageInput {
    data: Uint8Array;
    mediaType: string;
    name?: string;
}
interface NativeImageTarget {
    width: number;
    height: number;
    maxBytes: number;
}
interface NativeUpload {
    data: AsyncIterable<Uint8Array>;
    signal?: AbortSignal;
    name?: string;
}
interface NativeAttachmentStore {
    readonly root: string;
    imageLimits: Record<string, unknown>;
    normalizationPolicy?: {
        maxPixels: number;
        maxDimension: number;
        maxBytes: number;
    };
    imageCompressionConcurrency?: number;
    saveFileStream(args: NativeUpload): Promise<NativeFileRef>;
    saveImages(inputs: readonly NativeImageInput[]): Promise<readonly NativeImageRef[]>;
    fileHostPath(ref: NativeFileRef): string | undefined;
    readFileStream(ref: NativeFileRef, signal?: AbortSignal): AsyncIterable<Uint8Array>;
    imageHostPath(ref: NativeImageRef): string | undefined;
    readImage(ref: NativeImageRef, signal?: AbortSignal): Promise<{
        ref: NativeImageRef;
        data: Uint8Array;
    }>;
    readImageRequest(ref: NativeImageRef, target: NativeImageTarget, signal?: AbortSignal): Promise<{
        attachment: NativeImageRef;
        data: Uint8Array;
    }>;
}
interface NativeHost {
    root?: object;
    get?(name: string): unknown;
}
type Location = NonNullable<ReturnType<LocalFileStore['location']>>;
export declare class ManagedDshFiles implements DshFileBridge {
    private readonly files;
    private readonly uploads;
    private readonly fs;
    private readonly createImageStore;
    private readonly reader;
    readonly readOnDemand: true;
    private readonly references;
    private readonly imageStores;
    readonly close: () => void;
    private constructor();
    static create(host: NativeHost, files: LocalFileStore, reader: Pick<FileService, 'open'>): ManagedDshFiles | undefined;
    owns(ref: NativeFileRef): boolean;
    private location;
    filePath(ref: NativeFileRef): string | undefined;
    fileBytes(ref: NativeFileRef, signal?: AbortSignal): AsyncIterable<Uint8Array>;
    imageStore(location: Location): NativeAttachmentStore;
    image(ref: NativeImageRef): {
        store: NativeAttachmentStore;
        ref: NativeImageRef;
    } | undefined;
    sweep(): void;
    readText(id: string, signal: AbortSignal): Promise<string>;
    validateInputs(files: readonly FileDescriptor[]): void;
    prepareInputs(request: Parameters<NonNullable<DshFileBridge['prepareInputs']>>[0], signal: AbortSignal): Promise<readonly DshPromptPart[]>;
}
export {};
