import { opendir, stat } from 'node:fs/promises';
import ignore from 'ignore';
import { BotError } from '../core/errors.js';
import { isPublicWorkspacePath, readWorkspaceIgnore, readWorkspaceText, resolveWorkspacePath } from './workspace-files.js';
const entryLimit = 4096;
const searchBytes = 16 * 1024 * 1024;
const byteLimitReached = new Error('workspace search byte limit');
const outputLimit = 6000;
const matchesPerFileInDirectory = 4;
const generatedDirectories = new Set(['dist', 'build', 'coverage', '__pycache__']);
function pathArgument(value) {
    if (value === undefined || value === '' || value === '.' || value === './')
        return '';
    const path = typeof value === 'string' ? value.replace(/^\.\//u, '').replace(/\/$/u, '') : '';
    if (!isPublicWorkspacePath(path))
        throw new BotError('WORKSPACE_PATH', '请使用当前工作区内的公开相对路径。');
    return path;
}
async function directoryRules(target, { path, parents }, signal, charge) {
    const patterns = await readWorkspaceIgnore(target, signal);
    if (!patterns)
        return parents;
    charge?.(Buffer.byteLength(patterns));
    const rules = ignore({ ignorecase: false }).add(parents);
    if (!path)
        return rules.add(patterns);
    const base = '/' + path.replace(/[[\]*?]/gu, '\\$&') + '/';
    // 将子目录规则锚定在工作区路径上。合并后，子目录可以恢复父规则排除的项目。
    for (const line of patterns.split(/\r?\n/u)) {
        if (!line.trim() || line.startsWith('#'))
            continue;
        const negative = line.startsWith('!');
        const pattern = negative ? line.slice(1) : line;
        if (!pattern || pattern === '/')
            continue;
        const anchored = pattern.replace(/\/$/u, '').includes('/');
        rules.add((negative ? '!' : '') + base + (anchored ? '' : '**/') + pattern.replace(/^\//u, ''));
    }
    return rules;
}
async function startingPath(root, path, signal) {
    let current = { path: '', parents: ignore({ ignorecase: false }) };
    for (const part of path ? path.split('/') : []) {
        signal.throwIfAborted();
        if (current.path && current.parents.ignores(current.path + '/'))
            throw new BotError('WORKSPACE_PATH', '该路径已被工作区的忽略规则排除。');
        const parents = await directoryRules(await resolveWorkspacePath(root, current.path), current, signal);
        const next = current.path ? current.path + '/' + part : part;
        current = { path: next, parents };
    }
    return current;
}
async function workspaceEntries(root, scope, limit, signal, options = {}) {
    const { path } = scope;
    const entries = [];
    let rules = scope.parents;
    let inspected = 0;
    let truncated = false;
    try {
        const target = await resolveWorkspacePath(root, path);
        const before = await stat(target);
        if (path && rules.ignores(before.isDirectory() ? path + '/' : path))
            throw new BotError('WORKSPACE_PATH', '该路径已被工作区的忽略规则排除。');
        if (options.allowFile && before.isFile())
            return { entries: [{ path, directory: false }], inspected: 1, truncated: false, rules };
        if (!before.isDirectory())
            throw new BotError('WORKSPACE_DIRECTORY', '请指定要列出的目录。');
        rules = await directoryRules(target, scope, signal, options.charge);
        for await (const entry of await opendir(target)) {
            signal.throwIfAborted();
            if (inspected === limit) {
                truncated = true;
                break;
            }
            inspected++;
            const child = path ? path + '/' + entry.name : entry.name;
            if (isPublicWorkspacePath(child) && (entry.isDirectory() || entry.isFile()) && !rules.ignores(entry.isDirectory() ? child + '/' : child)) {
                entries.push({ path: child, directory: entry.isDirectory() });
            }
        }
        const after = await stat(await resolveWorkspacePath(root, path));
        if (before.ino !== after.ino || before.dev !== after.dev)
            throw new Error('directory changed');
    }
    catch (error) {
        signal.throwIfAborted();
        if (error === byteLimitReached || error instanceof BotError)
            throw error;
        throw new BotError('WORKSPACE_DIRECTORY', '无法在当前工作区中列出该目录。');
    }
    entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    return { entries, inspected, truncated, rules };
}
export async function listWorkspaceFiles(root, args, signal) {
    const path = pathArgument(args.path);
    const offset = args.offset ?? 0;
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
        throw new BotError('WORKSPACE_OFFSET', '目录偏移必须是非负整数。');
    const directory = await startingPath(root, path, signal);
    const { entries, truncated } = await workspaceEntries(root, directory, entryLimit, signal);
    const lines = [];
    let length = 0;
    for (const entry of entries.slice(offset, offset + 50)) {
        if (lines.length && length + entry.path.length > outputLimit)
            break;
        lines.push(entry.path + (entry.directory ? '/' : ''));
        length += entry.path.length + 2;
    }
    const next = offset + lines.length;
    if (next < entries.length)
        lines.push('更多条目请使用 offset=' + next);
    if (truncated)
        lines.push('目录项较多，只列出了已扫描的条目。可直接指定子目录。');
    return lines.join('\n') || '此页没有可列出的项目文件或目录。';
}
function* matchingLines(path, text, query) {
    const lines = text.split(/\r?\n/u);
    for (const [index, line] of lines.entries()) {
        const column = line.toLowerCase().indexOf(query);
        if (column < 0)
            continue;
        const from = Math.max(0, column - 45);
        const end = column + query.length + 75;
        const snippet = (from ? '…' : '') + line.slice(from, end) + (end < line.length ? '…' : '');
        yield `${path}:${index + 1}: ${snippet}`;
    }
}
export async function searchWorkspaceFiles(root, args, signal) {
    const start = pathArgument(args.path);
    const mode = args.mode ?? 'content';
    const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
    if (!query || query.length > 160 || /[\r\n\u0000]/u.test(query) || (mode !== 'content' && mode !== 'path')) {
        throw new BotError('WORKSPACE_SEARCH', '请提供 1 至 160 字符的单行关键词，搜索方式为 content 或 path。');
    }
    const directories = [await startingPath(root, start, signal)];
    const matches = [];
    let remainingEntries = entryLimit;
    let remainingBytes = searchBytes;
    let outputLength = 0;
    let incomplete = false;
    const charge = (bytes) => {
        if (bytes > remainingBytes)
            throw byteLimitReached;
        remainingBytes -= bytes;
    };
    const add = (match) => {
        if (matches.length >= 30 || outputLength + match.length + 1 > outputLimit)
            return false;
        matches.push(match);
        outputLength += match.length + 1;
        return true;
    };
    const result = (limited) => {
        const body = matches.join('\n') || '在已搜索的项目文件中未找到匹配。可用更短的关键词，或切换到 path 模式按文件名查找。';
        return limited ? body + '\n结果不完整，请缩小搜索范围到子目录、单个文件或更具体的关键词。' : body;
    };
    for (const directory of directories) {
        signal.throwIfAborted();
        if (remainingEntries === 0)
            return result(true);
        let listing;
        try {
            listing = await workspaceEntries(root, directory, remainingEntries, signal, { allowFile: true, charge });
        }
        catch (error) {
            signal.throwIfAborted();
            if (error === byteLimitReached)
                return result(true);
            if (directory.path === start)
                throw error;
            incomplete = true;
            continue;
        }
        remainingEntries -= listing.inspected;
        incomplete ||= listing.truncated;
        for (const entry of listing.entries) {
            signal.throwIfAborted();
            if (entry.directory) {
                if (!generatedDirectories.has(entry.path.split('/').at(-1)))
                    directories.push({ path: entry.path, parents: listing.rules });
            }
            else if (mode === 'path') {
                if (entry.path.toLowerCase().includes(query) && !add(entry.path))
                    return result(true);
            }
            else {
                let text;
                try {
                    text = await readWorkspaceText(root, entry.path, signal, charge);
                }
                catch (error) {
                    signal.throwIfAborted();
                    if (error === byteLimitReached)
                        return result(true);
                    if (start === entry.path)
                        throw new BotError('WORKSPACE_FILE', '搜索单个文件时需要不超过 1 MiB 的 UTF-8 文本。');
                    continue;
                }
                let count = 0;
                for (const match of matchingLines(entry.path, text, query)) {
                    if (entry.path !== start && count === matchesPerFileInDirectory) {
                        incomplete = true;
                        break;
                    }
                    if (!add(match))
                        return result(true);
                    count++;
                }
            }
        }
    }
    return result(incomplete);
}
