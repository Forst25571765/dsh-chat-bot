import ignore from 'ignore';
export type WorkspacePath = {
    path: string;
    parents: ignore.Ignore;
};
export declare function directoryRules(target: string, { path, parents }: WorkspacePath, signal: AbortSignal, charge?: (bytes: number) => void): Promise<ignore.Ignore>;
export declare function startingPath(root: string, path: string, signal: AbortSignal): Promise<WorkspacePath>;
