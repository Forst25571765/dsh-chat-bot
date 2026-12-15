import { createHash } from 'node:crypto'
import type { ChatMessage } from '../contracts.js'
import type { BotConfig } from '../config.js'
import type { SessionRouter } from '../session-router.js'
import type { AuthorizationService } from '../authorization.js'
import type { FileDescriptor, FileIngress, FileOrigin, FileRef, FileScope, FileStore, FileTransfer, IncomingAttachment, IncomingFile, StoredFile } from '../ports/files.js'
import { BotError } from '../errors.js'

/** 文件授权在核心执行，平台负责字节传输，存储实现不决定业务受众。 */
export class FileService implements FileIngress {
  private readonly limits
  constructor(private readonly config: BotConfig, private readonly auth: AuthorizationService, private readonly store?: FileStore,
    private readonly router?: Pick<SessionRouter, 'fileWorkspaceFor' | 'selectedNative' | 'workspaceAllowed'>) {
    this.limits = { maxFiles: 8, maxFileBytes: 20 * 1024 * 1024, maxTotalBytes: 50 * 1024 * 1024, ...config.files }
    if ([this.limits.maxFiles, this.limits.maxFileBytes, this.limits.maxTotalBytes].some(value => !Number.isSafeInteger(value) || value <= 0)
      || this.limits.maxFiles > 32 || (this.limits.allowedMediaTypes !== undefined && (!Array.isArray(this.limits.allowedMediaTypes)
        || this.limits.allowedMediaTypes.some(value => typeof value !== 'string' || !value)))) {
      throw new BotError('FILE_CONFIG', '文件数量、字节预算或类型配置不合法。')
    }
    if (store && (['get', 'put', 'open', 'delete'] as const).some(method => typeof store[method] !== 'function')) {
      throw new BotError('FILE_CONFIG', '文件存储必须实现元数据、写入、读取及删除接口。')
    }
  }

  private storage(): FileStore {
    if (!this.store) throw new BotError('FILE_STORE_UNAVAILABLE', '当前未接入文件存储，暂不能处理附件。')
    return this.store
  }

  private scope(message: ChatMessage, workspaceId = this.router?.fileWorkspaceFor(message) ?? this.config.workspaceId): FileScope {
    return { botId: this.auth.botId, workspaceId, platform: message.platform,
      accountId: message.botId, chatType: message.chatType, chatId: message.chatId, threadId: message.threadId ?? '', ownerId: message.senderId }
  }

  scopeFor(message: ChatMessage, workspaceId?: string): FileScope { this.auth.authorize(message); return this.scope(message, workspaceId) }

  private metadata(file: { name: string; mediaType: string; sizeBytes?: number }): void {
    if (!file.name || file.name.length > 255 || /[/\\\u0000-\u001f\u007f]/u.test(file.name)
      || !file.mediaType || !/^[\w.+-]+\/[\w.+-]+$/.test(file.mediaType)
      || (file.sizeBytes !== undefined && (!Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 0 || file.sizeBytes > this.limits.maxFileBytes))
      || (this.limits.allowedMediaTypes && !this.limits.allowedMediaTypes.includes(file.mediaType))) {
      throw new BotError('FILE_INVALID', '附件名称、类型或大小不符合当前文件策略。')
    }
  }

  private async resolve(message: ChatMessage, refs: readonly FileRef[], permission: string, signal: AbortSignal, origin?: FileOrigin,
    workspaceId?: string): Promise<FileDescriptor[]> {
    signal.throwIfAborted()
    this.auth.require(message, permission)
    if (!Array.isArray(refs) || refs.length > this.limits.maxFiles || new Set(refs.map(ref => ref?.id)).size !== refs.length) {
      throw new BotError('FILE_LIMIT', '附件数量超过限制或包含重复引用。')
    }
    const result: FileDescriptor[] = []
    let total = 0
    for (const ref of refs) {
      if (!ref || typeof ref.id !== 'string' || !/^[\w-]{1,128}$/.test(ref.id)) throw new BotError('FILE_INVALID', '附件必须使用有效的托管文件 ID。')
      const stored = await this.storage().get(ref.id, signal)
      signal.throwIfAborted()
      this.auth.require(message, permission)
      if (!stored && permission === 'file.read' && message.replyToMessageId && !message.attachments?.length) {
        throw new BotError('FILE_EXPIRED', '原附件已失效，请重新上传。')
      }
      if (!stored || stored.id !== ref.id || !(permission === 'file.read' && !origin ? this.canRead(stored, message) : this.owns(stored, message, workspaceId))) {
        throw new BotError('FILE_ACCESS_DENIED', '附件不存在或不属于你在当前聊天中的文件。')
      }
      this.metadata(stored)
      if (!Number.isSafeInteger(stored.sizeBytes) || stored.sizeBytes < 0
        || !Number.isFinite(stored.createdAt) || (stored.expiresAt !== undefined && (!Number.isFinite(stored.expiresAt) || stored.expiresAt <= Date.now()))) {
        throw new BotError('FILE_EXPIRED', '附件已失效，请重新上传。')
      }
      if (origin && (origin.kind === 'generated'
        ? stored.origin?.kind !== 'generated' || stored.origin.requestId !== origin.requestId
        : stored.origin?.kind !== 'incoming' || stored.origin.messageId !== origin.messageId)) {
        throw new BotError('FILE_ACCESS_DENIED', origin.kind === 'generated' ? '输出文件不属于当前任务。' : '文件不属于原消息。')
      }
      total += stored.sizeBytes
      if (total > this.limits.maxTotalBytes) throw new BotError('FILE_LIMIT', '附件总大小超过本次任务预算。')
      result.push({ id: stored.id, name: stored.name, mediaType: stored.mediaType, sizeBytes: stored.sizeBytes })
    }
    return result
  }

  private owns(file: StoredFile, message: ChatMessage, workspaceId?: string): boolean {
    const expected = this.scope(message, workspaceId)
    return Boolean(file.scope) && Object.entries(expected).every(([key, value]) => (key === 'threadId' ? file.scope.threadId ?? '' : file.scope[key as keyof FileScope]) === value)
  }

  private canRead(file: StoredFile, message: ChatMessage): boolean {
    if (this.owns(file, message)) return true
    return message.chatType === 'group' && Boolean(file.scope) && file.origin.kind === 'incoming'
      && file.origin.messageId === message.replyToMessageId && !message.attachments?.length
      && this.owns(file, { ...message, senderId: file.scope.ownerId })
  }

  inputs(message: ChatMessage, refs: readonly FileRef[], signal: AbortSignal): Promise<FileDescriptor[]> {
    return this.resolve(message, refs, 'file.read', signal)
  }

  async outputs(message: ChatMessage, refs: readonly FileRef[], requestId: string, signal: AbortSignal, workspaceId?: string): Promise<FileTransfer[]> {
    const origin = { kind: 'generated' as const, requestId }
    const files = await this.resolve(message, refs, 'file.send', signal, origin, workspaceId)
    return files.map(file => ({ file, open: readSignal => this.read(message, file, 'file.send', readSignal, origin, workspaceId) }))
  }

  async ownerTransfer(message: ChatMessage, ref: FileRef, origin: FileOrigin, workspaceId: string, signal: AbortSignal): Promise<FileTransfer> {
    const [file] = await this.resolve(message, [ref], 'owner.files', signal, origin, workspaceId)
    return { file: file!, open: readSignal => this.read(message, file!, 'owner.files', readSignal, origin, workspaceId) }
  }

  private async read(message: ChatMessage, ref: FileRef, permission: string, signal: AbortSignal, origin?: FileOrigin,
    workspaceId?: string): Promise<AsyncIterable<Uint8Array>> {
    const [file] = await this.resolve(message, [ref], permission, signal, origin, workspaceId)
    const content = await this.storage().open(ref.id, signal)
    signal.throwIfAborted()
    const authorize = () => this.auth.require(message, permission)
    return (async function* () {
      let bytes = 0
      for await (const chunk of content) {
        signal.throwIfAborted(); authorize()
        if (!(chunk instanceof Uint8Array) || (bytes += chunk.byteLength) > file!.sizeBytes) throw new BotError('FILE_INVALID', '文件实际内容超过托管元数据声明。')
        yield chunk
      }
      if (bytes !== file!.sizeBytes) throw new BotError('FILE_INVALID', '文件实际内容与托管元数据不一致。')
    })()
  }

  open(message: ChatMessage, ref: FileRef, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> { return this.read(message, ref, 'file.read', signal) }

  async remove(message: ChatMessage, ref: FileRef, signal: AbortSignal): Promise<void> {
    await this.resolve(message, [ref], 'file.delete', signal)
    await this.storage().delete(ref.id, signal)
  }

  async receive(message: ChatMessage, file: IncomingFile, content: AsyncIterable<Uint8Array>, signal: AbortSignal): Promise<FileRef> {
    const session = this.config.ownerNative && message.chatType === 'direct' && this.auth.isOwner(message)
      ? this.router?.selectedNative(message) : undefined
    const workspaceId = session?.native?.workspaceId
    if (session) {
      this.auth.require(message, 'owner.files')
      this.auth.requireResumeAccess(message, session)
      if (!workspaceId || !this.router?.workspaceAllowed(message, workspaceId)) throw new BotError('WORKSPACE_SCOPE', '请先选择已授权的文件工作区。')
    }
    const stored = await this.storeIncoming(message, file, content, signal, this.limits.maxFileBytes, workspaceId)
    return { id: stored.id }
  }

  async receiveBatch(message: ChatMessage, files: readonly IncomingAttachment[], signal: AbortSignal, workspaceId?: string): Promise<FileRef[]> {
    signal.throwIfAborted()
    this.auth.require(message, 'file.write')
    this.auth.require(message, 'file.read')
    if (files.length > this.limits.maxFiles || new Set(files.map(file => file.sourceId)).size !== files.length) {
      throw new BotError('FILE_LIMIT', '附件数量超过限制或包含重复引用。')
    }
    let declared = 0
    for (const file of files) {
      this.metadata(file)
      declared += file.sizeBytes ?? 0
    }
    if (declared > this.limits.maxTotalBytes) throw new BotError('FILE_LIMIT', '附件总大小超过本次任务预算。')
    const refs: FileRef[] = []
    let remaining = this.limits.maxTotalBytes
    for (const file of files) {
      const content = (async function* () { yield* file.open(signal) })()
      const stored = await this.storeIncoming(message, file, content, signal, remaining, workspaceId)
      remaining -= stored.sizeBytes
      refs.push({ id: stored.id })
    }
    return refs
  }

  private async storeIncoming(message: ChatMessage, file: IncomingFile, content: AsyncIterable<Uint8Array>, signal: AbortSignal, remaining: number, workspaceId?: string): Promise<StoredFile> {
    signal.throwIfAborted()
    this.auth.require(message, 'file.write')
    this.metadata(file)
    if (!file.sourceId || file.sourceId.length > 256) throw new BotError('FILE_INVALID', '缺少稳定的入站附件标识。')
    const scope = this.scope(message, workspaceId)
    const origin = { kind: 'incoming' as const, messageId: message.messageId }
    const idempotencyKey = createHash('sha256').update(JSON.stringify([scope, origin, file.sourceId])).digest('hex')
    const maximum = Math.min(this.limits.maxFileBytes, remaining)
    const authorize = () => this.auth.require(message, 'file.write')
    let bytes = 0
    const guarded = async function* () {
      for await (const chunk of content) {
        signal.throwIfAborted(); authorize()
        if (!(chunk instanceof Uint8Array) || (bytes += chunk.byteLength) > maximum) throw new BotError('FILE_LIMIT', '附件实际大小超过上传预算。')
        yield chunk
      }
      if (file.sizeBytes !== undefined && bytes !== file.sizeBytes) throw new BotError('FILE_INVALID', '附件实际大小与声明不一致。')
    }
    const stored = await this.storage().put({ sourceId: file.sourceId, name: file.name, mediaType: file.mediaType,
      sizeBytes: file.sizeBytes, scope, origin, idempotencyKey, content: guarded() }, signal)
    signal.throwIfAborted()
    authorize()
    if (!this.owns(stored, message, workspaceId) || stored.origin.kind !== 'incoming' || stored.origin.messageId !== message.messageId
      || !/^[\w-]{1,128}$/.test(stored.id)) throw new BotError('FILE_ACCESS_DENIED', '文件存储返回了不匹配的附件归属。')
    this.metadata(stored)
    if (!Number.isSafeInteger(stored.sizeBytes) || !Number.isFinite(stored.createdAt)
      || (stored.expiresAt !== undefined && (!Number.isFinite(stored.expiresAt) || stored.expiresAt <= Date.now()))) {
      throw new BotError('FILE_EXPIRED', '文件存储返回了失效的附件，请重新上传。')
    }
    if (stored.sizeBytes > remaining) throw new BotError('FILE_LIMIT', '附件总大小超过本次任务预算。')
    return stored
  }
}
