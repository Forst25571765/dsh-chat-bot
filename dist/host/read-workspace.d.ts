import type { HostAccess } from './access.js';
import { type HostWorkspaceRegistry } from './dsh-host-gateway.js';
import type { AttachmentToolRegistry } from './read-attachment.js';
export declare const workspaceReadTool = "read_workspace_file";
export declare function registerWorkspaceReader(tools: AttachmentToolRegistry, access: HostAccess, workspaces: HostWorkspaceRegistry): () => void;
