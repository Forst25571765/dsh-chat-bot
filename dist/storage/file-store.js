import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { BotError } from '../core/errors.js';
const retentionMs = 24 * 60 * 60 * 1000;
const fileIdPattern = /^file-([a-f0-9]{64})-[a-f0-9-]{36}$/u;
const storageKeyPattern = /^[a-f0-9]{64}$/u;
const stagingPrefix = '.upload-';
/** 原件和元数据一起发布。任务状态决定保留期，进程重启不会重算已度过的时间。 */
export class LocalFileStore {
    directory;
    tasks;
    now;
    constructor(directory, tasks, now = Date.now) {
        this.directory = directory;
        this.tasks = tasks;
        this.now = now;
    }
    metadata(key) {
        try {
            return JSON.parse(readFileSync(join(this.directory, key, 'metadata.json'), 'utf8'));
        }
        catch (error) {
            if (error.code === 'ENOENT')
                return;
            throw error;
        }
    }
    expiresAt(file, use) {
        return use?.active ? undefined : Math.max(file.createdAt, use?.finishedAt ?? 0) + retentionMs;
    }
    withExpiry(file) {
        return { ...file, expiresAt: this.expiresAt(file, this.tasks.attachmentUses(file.id).get(file.id)) };
    }
    async get(id, signal) {
        signal.throwIfAborted();
        const key = id.match(fileIdPattern)?.[1];
        if (!key)
            return;
        const file = this.metadata(key);
        if (file?.id === id)
            return this.withExpiry(file);
    }
    /** 宿主适配器使用的托管路径，模型输入不能直接指定。 */
    location(id) {
        const key = id.match(fileIdPattern)?.[1];
        if (!key)
            return;
        const stored = this.metadata(key);
        if (stored?.id !== id)
            return;
        const file = this.withExpiry(stored);
        if (file.expiresAt === undefined || file.expiresAt > this.now())
            return { directory: join(this.directory, key), file };
    }
    *ids() {
        let names;
        try {
            names = readdirSync(this.directory);
        }
        catch (error) {
            if (error.code === 'ENOENT')
                return;
            throw error;
        }
        for (const name of names) {
            if (!storageKeyPattern.test(name))
                continue;
            const file = this.metadata(name);
            if (file)
                yield file.id;
        }
    }
    async put(request, signal) {
        signal.throwIfAborted();
        const key = createHash('sha256').update(request.idempotencyKey).digest('hex');
        const known = this.metadata(key);
        if (known)
            return this.withExpiry(known);
        mkdirSync(this.directory, { recursive: true, mode: 0o700 });
        const temporary = mkdtempSync(join(this.directory, stagingPrefix));
        try {
            const body = join(temporary, 'content');
            await pipeline(request.content, createWriteStream(body, { flags: 'wx', mode: 0o600 }), { signal });
            signal.throwIfAborted();
            const sizeBytes = statSync(body).size;
            if (request.sizeBytes !== undefined && request.sizeBytes !== sizeBytes)
                throw new BotError('FILE_INVALID', '附件实际大小与声明不一致。');
            const concurrent = this.metadata(key);
            if (concurrent)
                return this.withExpiry(concurrent);
            const file = { id: `file-${key}-${randomUUID()}`, name: request.name, mediaType: request.mediaType,
                sizeBytes, scope: request.scope, origin: request.origin, createdAt: this.now() };
            writeFileSync(join(temporary, 'metadata.json'), JSON.stringify(file), { flag: 'wx', mode: 0o600 });
            renameSync(temporary, join(this.directory, key));
            return { ...file, expiresAt: this.expiresAt(file) };
        }
        finally {
            rmSync(temporary, { recursive: true, force: true });
        }
    }
    async open(id, signal) {
        signal.throwIfAborted();
        const location = this.location(id);
        if (!location)
            throw new BotError('FILE_EXPIRED', '附件已失效，请重新上传。');
        return createReadStream(join(location.directory, 'content'), { signal });
    }
    async delete(id, signal) {
        signal.throwIfAborted();
        const key = id.match(fileIdPattern)?.[1];
        if (key && this.metadata(key)?.id === id)
            rmSync(join(this.directory, key), { recursive: true, force: true });
    }
    sweep(removeStaging = false) {
        let names;
        try {
            names = readdirSync(this.directory);
        }
        catch (error) {
            if (error.code === 'ENOENT')
                return;
            throw error;
        }
        const uses = this.tasks.attachmentUses();
        const now = this.now();
        for (const name of names) {
            if (removeStaging && name.startsWith(stagingPrefix)) {
                rmSync(join(this.directory, name), { recursive: true, force: true });
            }
            else if (storageKeyPattern.test(name)) {
                const file = this.metadata(name);
                if (!file)
                    continue;
                const expiresAt = this.expiresAt(file, uses.get(file.id));
                if (expiresAt !== undefined && expiresAt <= now)
                    rmSync(join(this.directory, name), { recursive: true, force: true });
            }
        }
    }
}
