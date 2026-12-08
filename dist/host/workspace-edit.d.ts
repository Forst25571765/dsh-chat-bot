import type { ChatMessage } from '../core/contracts.js';
import type { HostAccess } from './access.js';
import { type HostWorkspaceRegistry } from './dsh-host-gateway.js';
import type { HostControlContext, HostInteractions } from './interactions.js';
import type { TextToolRegistry } from './tool-registry.js';
export declare const workspaceEditTool = "edit_workspace_file";
type Target = {
    targetKey: string;
};
interface HostFileSystem {
    readonly sandboxMode?: string;
    processPathFromHostPath(path: string): string | undefined;
    processPath(target: Target): string;
    resolve(path: string, options: {
        signal: AbortSignal;
    }): Promise<Target>;
    contains(parent: Target, child: Target): boolean;
    stat(target: Target, signal: AbortSignal): Promise<{
        type: string;
        version: string;
    } | undefined>;
    readBytes(target: Target, signal: AbortSignal, maxBytes: number): Promise<Uint8Array>;
    writeText(target: Target, content: string, intent: {
        kind: 'replaceIfVersion';
        version: string;
    }, signal: AbortSignal, sandboxPolicy?: unknown): Promise<{
        version: string;
    }>;
}
export declare function workspaceEditFileSystem(host: HostControlContext): HostFileSystem | undefined;
export declare function registerWorkspaceEditor(tools: TextToolRegistry, fs: HostFileSystem, host: HostControlContext, access: HostAccess, workspaces: HostWorkspaceRegistry, interactions: HostInteractions, selected: (message: ChatMessage) => string): () => void;
export {};
