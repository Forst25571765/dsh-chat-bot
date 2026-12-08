import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { BotError } from '../core/errors.js'

const byteLimit = 1024 * 1024

export function isPublicWorkspacePath(path: string): boolean {
  return !isAbsolute(path) && !/[\\\u0000-\u001f\u007f]/u.test(path)
    && path.split('/').every(part => part && !part.startsWith('.') && part !== 'node_modules')
    && !/(?:\.env|\.local\.patch\.ya?ml|\.pem|\.key)$/iu.test(path)
}

/** root 是本轮从工作区注册表取得的规范目录。空相对路径表示根目录。 */
export async function resolveWorkspacePath(root: string, path: string): Promise<string> {
  if (path && !isPublicWorkspacePath(path)) throw new BotError('WORKSPACE_PATH', '请使用工作区内公开文件或目录的相对路径。')
  const target = resolve(root, path)
  const canonical = await realpath(target).catch(() => undefined)
  if (canonical !== target) throw new BotError('WORKSPACE_PATH', '此路径无法作为当前工作区的公开路径访问。')
  return target
}

export async function readWorkspaceText(root: string, path: string, signal: AbortSignal, charge?: (bytes: number) => void): Promise<string> {
  return readCanonicalText(await resolveWorkspacePath(root, path), signal, charge)
}

/** 忽略规则只用于筛选目录项，不作为工具结果返回。 */
export async function readWorkspaceIgnore(directory: string, signal: AbortSignal): Promise<string> {
  try { return await readCanonicalText(join(directory, '.gitignore'), signal) }
  catch (error) {
    signal.throwIfAborted()
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw new BotError('WORKSPACE_DIRECTORY', '无法读取该目录的忽略规则。')
  }
}

async function readCanonicalText(target: string, signal: AbortSignal, charge?: (bytes: number) => void): Promise<string> {
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > byteLimit) throw new Error('unsupported file')
    charge?.(info.size)
    const chunks: Buffer[] = []
    for await (const chunk of file.createReadStream({ end: info.size, autoClose: false, signal })) chunks.push(Buffer.from(chunk))
    const bytes = Buffer.concat(chunks)
    const current = await stat(target)
    if (bytes.length !== info.size || bytes.includes(0) || await realpath(target) !== target
      || info.ino !== current.ino || info.dev !== current.dev) throw new Error('invalid or changed file')
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } finally { await file.close() }
}
