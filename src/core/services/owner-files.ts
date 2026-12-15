import { createHash } from 'node:crypto'
import type { ChatMessage } from '../contracts.js'
import type { FileRef, FileTransfer } from '../ports/files.js'
import type { NativeFileContext, OwnerFileEntry } from '../ports/repositories.js'
import type { CommandReply } from '../commands/registry.js'
import type { FileService } from './files.js'
import type { ServiceDependencies } from './context.js'
import { BotError } from '../errors.js'

export function fileCode(ref: FileRef): string {
  return createHash('sha256').update(ref.id).digest('hex').slice(0, 10).toUpperCase()
}

function unique(entries: OwnerFileEntry[], code: string): OwnerFileEntry {
  const matches = entries.filter(file => fileCode(file) === code.toUpperCase())
  if (matches.length !== 1) throw new BotError('FILE_MISSING', '文件短码无效、已过期或不唯一，请重新查看文件清单。')
  return matches[0]!
}

/** 短码只用于选择。索引、托管文件的来源和当前会话的工作区分别校验。 */
export class OwnerFileService {
  constructor(private readonly options: ServiceDependencies, private readonly files: FileService) {}

  private workspace(message: ChatMessage): string {
    const { config, router, auth, store } = this.options
    auth.require(message, 'owner.files')
    if (!config.ownerNative || !store.ownerFiles || !store.hasNativeInputs) throw new BotError('FILE_UNAVAILABLE', '当前未启用原生会话文件服务。')
    const session = router.selectedNative(message)
    if (session) auth.requireResumeAccess(message, session)
    const id = session ? session.native?.workspaceId : router.currentWorkspace(message)
    if (!id || !router.workspaceAllowed(message, id)) throw new BotError('WORKSPACE_SCOPE', '请先选择已授权的文件工作区。')
    return id
  }

  check(message: ChatMessage, workspaceId: string): void {
    if (this.workspace(message) !== workspaceId) throw new BotError('WORKSPACE_SCOPE', '当前文件工作区已改变，请重新选择文件。')
  }

  // 引用只读讨论或转发来的文件不能自动取得项目权限。
  target(message: ChatMessage, fresh: boolean, quoted: boolean): NativeFileContext | undefined {
    const { auth, router, config } = this.options
    if (!config.ownerNative || message.chatType !== 'direct' || !auth.isOwner(message)) return
    const session = router.selectedNative(message)
    if (!session) return
    if (!fresh && (quoted || message.replyToMessageId)) {
      const original = router.quotedEvent(message)
      if (!original?.nativeFiles || !original.message.attachments?.length || !message.text.trim()) return
      if (original.nativeFiles.sessionId !== session.sessionId || original.message.senderId !== message.senderId) {
        throw new BotError('FILE_SCOPE', '引用的原件属于其他会话，请切回原会话或重新上传。')
      }
      return { sessionId: session.sessionId, scope: this.files.scopeFor(message, this.workspace(message)), inputs: original.message.attachments }
    }
    if (!fresh && (!auth.allowed(message, ['owner.files']) || !session.native?.workspaceId
      || !router.workspaceAllowed(message, session.native.workspaceId))) return
    return { sessionId: session.sessionId, scope: this.files.scopeFor(message, this.workspace(message)) }
  }

  async plan(message: ChatMessage, target: NativeFileContext, text: string, signal: AbortSignal): Promise<NativeFileContext> {
    const { store, router } = this.options
    const { scope, sessionId } = target
    this.check(message, scope.workspaceId)
    if (router.selectedNative(message)?.sessionId !== sessionId) throw new BotError('SESSION_CHANGED', '当前会话已改变，请重新发送。')
    if (message.attachments?.length) {
      const lines = []
      for (const ref of message.attachments) {
        const { file } = await this.files.ownerTransfer(message, ref, { kind: 'incoming', messageId: message.messageId }, scope.workspaceId, signal)
        lines.push(this.options.commandLink('owner.files', fileCode(file)) + '  ' + file.name.slice(0, 64))
      }
      const receipt = !text.trim() ? '已保存原件。\n' + lines.join('\n')
        + '\n请发送处理要求。有多个文件时请发送「#短码 处理要求」。' : undefined
      return { ...target, inputs: message.attachments, receipt }
    }
    if (target.inputs?.length) return target
    const explicit = /^#([a-f0-9]{10})(?:\s+([\s\S]+))?$/iu.exec(text.trim())
    if (explicit) {
      if (!explicit[2]) throw new BotError('FILE_SELECTION', '请在短码后加上处理要求，例如「#短码 整理成一页」。')
      const entry = unique(store.ownerFiles!(scope).filter(entry => entry.sessionId === sessionId), explicit[1]!)
      await this.files.ownerTransfer(message, entry, entry.origin, scope.workspaceId, signal)
      return { ...target, inputs: [{ id: entry.id }] }
    }
    const pending = await this.available(message, scope.workspaceId, signal, sessionId)
    if (pending.length > 1) throw new BotError('FILE_SELECTION', '有多个待处理文件，请发送「#短码 处理要求」选择一份。\n' + this.lines(pending.slice(0, 6)))
    return pending.length ? { ...target, inputs: [{ id: pending[0]!.file.id }] } : target
  }

  private async available(message: ChatMessage, workspace: string, signal: AbortSignal, pendingSession?: string) {
    const entries = this.options.store.ownerFiles!(this.files.scopeFor(message, workspace), pendingSession)
    const values = []
    for (const entry of entries) {
      try {
        const { file } = await this.files.ownerTransfer(message, entry, entry.origin, workspace, signal)
        values.push({ file, entry })
      } catch (error) {
        if (!(error instanceof BotError && ['FILE_EXPIRED', 'FILE_ACCESS_DENIED', 'FILE_INVALID'].includes(error.code))) throw error
      }
    }
    return values
  }

  private lines(values: { file: { id: string; name: string }; entry: OwnerFileEntry }[]): string {
    return values.map(({ file, entry }) => {
      const label = entry.origin.kind === 'incoming' ? (entry.pending ? '原件，待处理' : '原件') : `结果第 ${entry.version} 版`
      return `${fileCode(file)}  ${file.name.slice(0, 64)}（${label}，会话 ${entry.sessionId.slice(-8)}）`
    }).join('\n')
  }

  async command(message: ChatMessage, args: string, signal: AbortSignal): Promise<CommandReply> {
    const ownerWorkspace = this.workspace(message)
    const { replies, store, commandLink } = this.options
    if (!args || /^page [1-9]\d*$/u.test(args)) {
      const entries = await this.available(message, ownerWorkspace, signal)
      const page = args ? Number(args.slice(5)) : 1
      const pages = Math.max(1, Math.ceil(entries.length / 6))
      if (page > pages) throw new BotError('USAGE', '没有这一页文件。')
      const text = entries.length ? [`文件（${page}/${pages}）`, this.lines(entries.slice((page - 1) * 6, page * 6)),
        '取回 ' + commandLink('owner.files', '短码'), ...(page < pages ? ['下一页 ' + commandLink('owner.files', 'page ' + (page + 1))] : [])].join('\n')
        : '当前工作区没有可取回的文件。'
      return { text, ownerWorkspace }
    }
    const entry = unique(store.ownerFiles!(this.files.scopeFor(message, ownerWorkspace)), args)
    await this.files.ownerTransfer(message, entry, entry.origin, ownerWorkspace, signal)
    if (!replies.canSendFiles?.(message)) throw new BotError('FILE_OUTPUT_UNAVAILABLE', '当前渠道尚未接入文件发送。')
    return { text: '', files: [{ id: entry.id }], ownerWorkspace }
  }

  async transfer(message: ChatMessage, workspace: string, refs: readonly FileRef[], signal: AbortSignal): Promise<FileTransfer[]> {
    this.check(message, workspace)
    const entry = this.options.store.ownerFiles!(this.files.scopeFor(message, workspace)).find(file => file.id === refs[0]?.id)
    if (!entry || refs.length !== 1) throw new BotError('FILE_MISSING', '找不到原文件。')
    const transfer = await this.files.ownerTransfer(message, entry, entry.origin, workspace, signal)
    return [{ file: transfer.file, validate: async checkSignal => {
      await this.files.ownerTransfer(message, entry, entry.origin, workspace, checkSignal)
      this.check(message, workspace)
    }, open: async readSignal => {
      this.check(message, workspace)
      const content = await transfer.open(readSignal)
      const check = () => this.check(message, workspace)
      return (async function* () {
        for await (const chunk of content) { check(); yield chunk }
        check()
      })()
    } }]
  }
}
