import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { BotError } from '../core/errors.js';
import { object } from './dsh-host-gateway.js';
export const workspaceReadTool = 'read_workspace_file';
const byteLimit = 1024 * 1024;
const pageLines = 80;
async function readText(root, path, signal) {
    const base = await realpath(root);
    const target = await realpath(resolve(base, path));
    if (relative(base, target).split(sep).join('/') !== path)
        throw new Error('indirect path');
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const info = await file.stat();
        if (!info.isFile() || info.size > byteLimit)
            throw new Error('unsupported file');
        const chunks = [];
        for await (const chunk of file.createReadStream({ end: byteLimit, autoClose: false, signal }))
            chunks.push(Buffer.from(chunk));
        const bytes = Buffer.concat(chunks);
        const current = await stat(target);
        if (bytes.length > byteLimit || bytes.includes(0) || await realpath(target) !== target
            || info.ino !== current.ino || info.dev !== current.dev)
            throw new Error('invalid or changed file');
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    }
    finally {
        await file.close();
    }
}
export function registerWorkspaceReader(tools, access, workspaces) {
    return tools.register({
        name: workspaceReadTool, description: '读取当前 DSH 工作区中的项目文本文件，例如 README.md 或 package.json。使用相对路径和可选的行偏移。',
        parameters: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'integer', minimum: 0 } },
            required: ['path'], additionalProperties: false },
        output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
        async execute(args, { agent, signal }) {
            const task = access.workspaceTask(agent);
            const root = workspaces.get(task.session.route.workspaceId)?.path;
            const { path, offset = 0 } = object(args);
            if (!root || typeof path !== 'string' || isAbsolute(path) || path.includes('\\') || path.includes('\0')
                || path.split('/').some(part => !part || part.startsWith('.') || part === 'node_modules')
                || /(?:\.env|\.local\.patch\.ya?ml|\.pem|\.key)$/i.test(path)) {
                throw new BotError('WORKSPACE_FILE', '请提供工作区内公开项目文件的相对路径。');
            }
            if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
                throw new BotError('WORKSPACE_FILE', '行偏移必须是非负整数。');
            let lines;
            try {
                lines = (await readText(root, path, signal)).split(/\r?\n/);
            }
            catch {
                signal.throwIfAborted();
                throw new BotError('WORKSPACE_FILE', '该路径无法作为当前工作区的文本文件读取。');
            }
            if (access.workspaceTask(agent).requestId !== task.requestId)
                throw new BotError('WORKSPACE_SCOPE', '工作区任务已变化。');
            const text = lines.slice(offset, offset + pageLines).map(line => line.length > 500 ? line.slice(0, 500) + '…' : line).join('\n');
            return path + '\n' + text + (offset + pageLines < lines.length ? '\n可继续读取 offset=' + (offset + pageLines) : '');
        },
    }, { when: ({ agent }) => access.isWorkspaceSession(agent) });
}
