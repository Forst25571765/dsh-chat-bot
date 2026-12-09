import type { FileService } from '../core/services/files.js';
import type { HostAccess } from './access.js';
import type { HostAgent } from './interactions.js';
export interface AttachmentToolRegistry {
    register(definition: {
        readonly name: string;
        readonly description: string;
        readonly parameters: Record<string, unknown>;
        readonly output: {
            readonly schema: {
                readonly type: 'string';
            };
            render(args: unknown, value: string): {
                type: 'text';
                text: string;
            }[];
        };
        execute(args: unknown, context: {
            readonly agent?: HostAgent;
            readonly signal: AbortSignal;
        }): Promise<string>;
    }, options: {
        when(context: {
            readonly agent: HostAgent;
        }): boolean;
    }): () => void;
}
export declare function registerAttachmentReader(tools: AttachmentToolRegistry, access: HostAccess, files: Pick<FileService, 'open'>, native?: {
    readText(id: string, signal: AbortSignal): Promise<string>;
}): () => void;
