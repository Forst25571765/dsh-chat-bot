import type { FileService } from '../core/services/files.js';
import type { HostAccess } from './access.js';
import type { TextToolRegistry } from './tool-registry.js';
export type { TextToolRegistry as AttachmentToolRegistry } from './tool-registry.js';
export declare function registerAttachmentReader(tools: TextToolRegistry, access: HostAccess, files: Pick<FileService, 'open'>): () => void;
