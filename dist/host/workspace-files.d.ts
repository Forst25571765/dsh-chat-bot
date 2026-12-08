export declare function isPublicWorkspacePath(path: string): boolean;
/** root 是本轮从工作区注册表取得的规范目录。空相对路径表示根目录。 */
export declare function resolveWorkspacePath(root: string, path: string): Promise<string>;
export declare function readWorkspaceText(root: string, path: string, signal: AbortSignal, charge?: (bytes: number) => void): Promise<string>;
/** 忽略规则只用于筛选目录项，不作为工具结果返回。 */
export declare function readWorkspaceIgnore(directory: string, signal: AbortSignal): Promise<string>;
