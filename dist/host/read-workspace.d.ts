import type { HostAccess } from './access.js';
import { type HostWorkspaceRegistry } from './dsh-host-gateway.js';
import type { TextToolRegistry } from './tool-registry.js';
export declare const workspaceReadTool = "read_workspace_file";
export declare const workspaceToolNames: readonly string[];
export declare function registerWorkspaceReader(tools: TextToolRegistry, access: HostAccess, workspaces: HostWorkspaceRegistry): () => void;
export declare function registerWorkspaceTools(tools: TextToolRegistry, access: HostAccess, workspaces: HostWorkspaceRegistry): () => void;
