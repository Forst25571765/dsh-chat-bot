import type { ChannelAdapter, ChatMessage, MessageContext, MessageHandler, TrackedReply } from './contracts.js'
import { BotError, publicError } from './errors.js'
import { KeyedQueue } from './queue.js'
import { requestIdFor } from './session-router.js'
import type { CommandRegistry, CommandReply } from './commands/registry.js'
import type { CommandContext } from './commands/types.js'
import { describeCommand } from './commands/help.js'
import type { CommandRecord, EventRecord } from './ports/repositories.js'
import type { ServiceDependencies } from './services/context.js'
import { SessionService } from './services/session.js'
import { HistoryService, type HistoryChoices } from './services/history.js'
import { TaskService } from './services/task.js'
import { InteractionService } from './services/interaction.js'
import { MemoryService } from './services/memory.js'
import { DeliveryService } from './services/delivery.js'
import { RecoveryService } from './services/recovery.js'
import { FileService } from './services/files.js'
import { OwnerFileService } from './services/owner-files.js'
import { PermissionsService } from './services/permissions.js'
import { sameFileRefs, type IncomingAttachment } from './ports/files.js'

export interface BotApplicationOptions extends Omit<ServiceDependencies, 'commandLink'> {
  readonly commands: CommandRegistry<CommandContext>
}

function sameMessage(left: ChatMessage, right: ChatMessage): boolean {
  return requestIdFor(left) === requestIdFor(right) && left.senderId === right.senderId && left.text === right.text
    && left.quotedText === right.quotedText && left.replyToMessageId === right.replyToMessageId
    && left.quotedReplyId === right.quotedReplyId && sameFileRefs(left.attachments, right.attachments)
}

function defaultAttachmentQuestion(files: readonly IncomingAttachment[] = []): string {
  const images = files.filter(file => file.mediaType.startsWith('image/')).length
  if (!images) return '请读取本次任务的附件，用中文总结能读到的内容，读不了时说明原因。'
  const question = '请用一到三句中文简述每张图片，指出可辨认的关键文字或报错。'
  return images === files.length ? question : question + '请一并简要概括所附文档的要点。'
}

function attachmentChatKey(message: ChatMessage): string {
  return JSON.stringify(['attachment', message.platform, message.botId, message.chatType, message.chatId,
    message.threadId ?? '', message.chatType === 'direct' ? message.senderId : ''])
}

function attachmentReferenceKey(message: ChatMessage, reference: string): string {
  return JSON.stringify([attachmentChatKey(message), reference])
}

/** 业务入口仅协调核心服务，平台规则和具体宿主由接口注入。 */
export class BotApplication {
  readonly handler: MessageHandler
  readonly services: CommandContext['services']
  readonly delivery: DeliveryService
  readonly recovery: RecoveryService
  private readonly controls = new KeyedQueue()
  private readonly attachmentIntake = new KeyedQueue()
  private readonly historyChoices: HistoryChoices = new Map()

  constructor(readonly options: BotApplicationOptions) {
    options.store.bindBotIdentity(options.auth.botId, options.auth.identities())
    options.router.setModeResolver(message => options.auth.modeFor(message))
    options.router.setWorkspaceAccessResolver(message => options.auth.allowed(message, ['workspace.select']))
    const dependencies: ServiceDependencies = { ...options, commandLink: (id, args) => options.commands.render(id, args),
      commandAllowed: (message, id) => this.commandAllowed(message, id) }
    const files = new FileService(options.config, options.auth, options.fileStore, options.router)
    this.delivery = new DeliveryService(dependencies, files, options.commands, message => this.help(message))
    this.services = this.createServices(options.auth, files)
    this.recovery = new RecoveryService(dependencies, this.delivery)
    this.handler = (message, signal, context) => this.handle(message, signal, context)
    for (const command of options.store.interruptedCommands()) {
      options.store.enqueueOutbox({ id: command.id, routeKey: command.routeKey, message: command.message,
        address: command.replyAddress, kind: 'command', state: 'ready', text: '上次控制请求在处理中断，请查询任务状态后重新发送命令。' })
      options.store.saveCommand({ ...command, phase: 'done' })
    }
  }

  commandAllowed(message: ChatMessage, id: string): boolean {
    const command = this.options.commands.get(id)
    return Boolean(command && this.options.auth.commandAllowed(message, command))
  }

  private help(message: ChatMessage): string {
    const { auth, commands } = this.options
    const menu = commands.help((_required, candidate) => auth.commandAllowed(message, candidate),
      candidate => describeCommand(candidate, message, this.options, this.services.memory))
    const hasTasks = ['task.status', 'task.stop', 'task.result'].some(id => this.commandAllowed(message, id))
    return hasTasks ? menu + '\n\n任务命令仅限本人使用。省略任务 ID 时，选择本人最近的任务。' : menu
  }

  private createServices(auth: ServiceDependencies['auth'], files = new FileService(this.options.config, auth, this.options.fileStore, this.options.router)): CommandContext['services'] {
    const dependencies: ServiceDependencies = { ...this.options, auth, commandLink: (id, args) => this.options.commands.render(id, args),
      commandAllowed: (message, id) => this.commandAllowed(message, id) }
    const memory = new MemoryService(dependencies)
    return { memory, files, ownerFiles: new OwnerFileService(dependencies, files),
      permissions: new PermissionsService(dependencies),
      sessions: new SessionService(dependencies), history: new HistoryService(dependencies, this.historyChoices),
      tasks: new TaskService(dependencies, this.delivery, memory, files),
      interactions: new InteractionService(dependencies) }
  }

  isControlMessage(message: ChatMessage, hasIncomingFiles = false): boolean {
    const event = this.options.store.getEvent(requestIdFor(message))
    if (event?.kind === 'task') return false
    const parsed = this.parseMessage(message, hasIncomingFiles)
    if (event?.kind === 'expand' || (!event && parsed.kind === 'expand')) return true
    const command = event?.commandId ? this.options.commands.get(event.commandId) : parsed.kind === 'command' ? parsed.command : undefined
    return (event?.kind === 'command' || parsed.kind === 'command') && command?.execution !== 'serial'
  }

  isAttachmentDiscussion(message: ChatMessage, hasIncomingFiles = false): boolean {
    return this.options.commands.parse(message.text).kind === 'text'
      && this.options.gateway.fileSupport?.readOnDemand === true
      && (hasIncomingFiles || !!message.attachments?.length || !!message.replyToMessageId || !!this.attachmentReference(message))
  }

  private parseMessage(message: ChatMessage, hasIncomingFiles = false) {
    const { commands, store } = this.options
    const parsed = commands.parse(message.text)
    if (parsed.kind !== 'text' || hasIncomingFiles || message.attachments?.length || message.replyToMessageId || this.attachmentReference(message)) return parsed
    const reader = this.delivery.details.reader(message)
    if (reader && (reader.expand === message.text.trim() || reader.expandCode?.(message))) return { kind: 'expand' as const }
    if (!['确认', '取消'].includes(message.text.trim()) || message.chatType !== 'direct') return parsed
    const event = store.getEvent(requestIdFor(message))
    const args = event ? (event.commandId === 'interaction.input' ? event.args : undefined) : this.services.interactions.workspaceEditReply(message)
    const command = commands.get('interaction.input')
    return args && command ? { kind: 'command' as const, command, name: command.name, args } : parsed
  }

  private attachmentReference(message: ChatMessage): string | undefined {
    if (message.quotedReplyId) {
      return this.options.store.getReplyContext(attachmentReferenceKey(message, message.quotedReplyId))?.messageId
    }
  }

  private rememberAttachment(message: ChatMessage, sources: readonly string[]): void {
    const { store } = this.options
    for (const source of sources) {
      const id = attachmentReferenceKey(message, source)
      if (!store.getReplyContext(id)) store.putReplyContext({ id, platform: message.platform, accountId: message.botId,
        chatId: message.chatId, messageId: message.messageId, receivedAt: Date.now(), data: requestIdFor(message) })
    }
  }

  private async admitTask(message: ChatMessage, id: string, inputText: string, signal: AbortSignal,
    context?: MessageContext): Promise<EventRecord> {
    const { auth, gateway, router, store, config } = this.options
    const incoming = context?.incomingFiles ?? []
    const previous = store.getEvent(id)
    const freshFile = !!message.attachments?.length || (incoming.length > 0 && !context?.incomingFilesFromQuote)
    if (!freshFile && !message.replyToMessageId) {
      // A replay keeps the original interpretation, even if the QQ quote has since been indexed.
      const replyToMessageId = previous ? previous.message.replyToMessageId : this.attachmentReference(message)
      if (replyToMessageId) message = { ...message, replyToMessageId }
    }
    const target = !previous ? this.services.ownerFiles.target(message, freshFile, !!context?.incomingFilesFromQuote) : undefined
    if (incoming.length && (freshFile || !message.replyToMessageId)) {
      auth.require(message, 'chat.submit', context?.source)
      if (!gateway.fileSupport?.input) throw new BotError('FILE_INPUT_UNAVAILABLE', '当前 DSH 未接入附件读取。')
      if (previous) {
        if (previous.kind !== 'task' || previous.message.attachments?.length !== incoming.length) {
          throw new BotError('EVENT_CONFLICT', '消息标识与原附件请求不一致。')
        }
        message = { ...message, attachments: previous.message.attachments }
      } else {
        const timeout = AbortSignal.timeout(config.timeoutMs)
        try {
          const attachments = await this.services.files.receiveBatch(message, incoming, AbortSignal.any([signal, timeout]), target?.scope.workspaceId)
          message = { ...message, attachments }
        } catch (error) {
          if (timeout.aborted) throw new BotError('FILE_TIMEOUT', '附件接收超时，请重新发送原附件。')
          throw error
        }
      }
    }
    const nativeFiles = target ? await this.services.ownerFiles.plan(message, target, inputText, signal) : previous?.nativeFiles
    const original = !nativeFiles && !message.attachments?.length && router.quotedEvent(message)
    const originalWorkspace = original && original.kind === 'task' && original.message.attachments?.length ? original.workspaceId : undefined
    const workspaceId = originalWorkspace ?? router.currentWorkspace(message)
    if (!router.workspaceAllowed(message, workspaceId)) throw new BotError('WORKSPACE_SCOPE', '原附件的工作区已不在当前授权范围内。')
    return store.transaction(() => {
      const baseText = !inputText.trim()
        && (incoming.length || message.attachments?.length || message.replyToMessageId) ? defaultAttachmentQuestion(incoming) : inputText
      const effectiveInput = message.quotedText
        ? (baseText.trim() ? `[引用消息]\n${message.quotedText}\n\n${baseText}` : `[引用消息]\n${message.quotedText}`)
        : baseText
      const event = store.admitEvent({ id, message, kind: 'task', workspaceId, nativeFiles, inputText: effectiveInput })
      if (!sameMessage(event.message, message)) throw new BotError('EVENT_CONFLICT', '消息标识与原请求不一致，已拒绝处理。')
      if (event.kind === 'task' && event.message.attachments?.length && message.platform === 'qq') {
        const sources = ['id:' + message.messageId]
        if (message.messageIndex) sources.push('idx:' + message.messageIndex)
        if (!freshFile && message.quotedReplyId) sources.push(message.quotedReplyId)
        this.rememberAttachment(message, sources)
      }
      return event
    })
  }

  private async handle(message: ChatMessage, signal: AbortSignal, context?: MessageContext): Promise<string | TrackedReply | undefined> {
    if (signal.aborted) return
    const { auth, store, commands } = this.options
    try {
      auth.authorize(message, context?.source)
      const address = context?.replyAddress
      if (address && (address.platform !== message.platform || address.botId !== message.botId || address.chatType !== message.chatType
        || address.chatId !== message.chatId || !address.messageId)) throw new BotError('REPLY_MISMATCH', '回复地址不属于当前渠道账号或聊天。')
      const id = requestIdFor(message)
      const incoming = context?.incomingFiles
      const freshFiles = Boolean(incoming?.length && !context?.incomingFilesFromQuote)
      const parsed = this.parseMessage(message, Boolean(incoming?.length))
      if (parsed.kind === 'command' && (message.attachments?.length || freshFiles)) throw new BotError('FILE_COMMAND', '系统命令暂不接收附件，请将文件作为普通任务发送。')
      const previousTask = store.getTask(id)
      const previousCommand = store.getCommand(id)
      if (previousTask && parsed.kind === 'command' && !sameMessage(previousTask.message, message)) return '该消息标识已用于任务，已拒绝重新解释为控制命令。'
      if (previousCommand && parsed.kind === 'text' && !sameMessage(previousCommand.message, message)) return '该消息标识已用于控制命令，已拒绝重新解释为任务。'
      let event: EventRecord
      if (parsed.kind === 'text') {
        const admit = () => this.admitTask(message, id, parsed.text, signal, context)
        event = incoming?.length || message.quotedReplyId || message.replyToMessageId
          ? await this.attachmentIntake.run(attachmentChatKey(message), admit) : await admit()
        message = event.message
      } else {
        const workspaceId = this.options.router.currentWorkspace(message)
        event = store.admitEvent(parsed.kind === 'expand' ? { id, message, workspaceId, kind: 'expand' }
          : { id, message, workspaceId, kind: 'command', commandId: parsed.command?.id ?? 'unknown:' + parsed.name, args: parsed.args })
        if (!sameMessage(event.message, message)) throw new BotError('EVENT_CONFLICT', '消息标识与原请求不一致，已拒绝处理。')
      }
      if (event.workspaceId && this.options.router.workspaceFor(message) !== event.workspaceId) {
        throw new BotError('WORKSPACE_SCOPE', '原消息的工作区已不在当前授权范围内。')
      }
      if (event.nativeFiles?.receipt) {
        const ownerWorkspace = event.nativeFiles.scope.workspaceId
        this.services.ownerFiles.check(message, ownerWorkspace)
        const receipt = store.enqueueOutbox({ id: id + ':receipt', kind: 'notice', state: 'ready', ownerWorkspace,
          routeKey: this.options.router.keyFor(message), message, address, permissions: ['owner.files'],
          text: event.nativeFiles.receipt })
        return this.delivery.packet(receipt)
      }
      if (event.kind === 'task') return await this.services.tasks.execute(message, signal, context, event.inputText ?? message.text)
      if (event.kind === 'expand') {
        return await this.controls.run(this.options.router.keyFor(message), async () =>
          this.delivery.packet(await this.delivery.details.expand(message, address, signal)))
      }
      const command = commands.get(event.commandId ?? (parsed.kind === 'command' ? parsed.command?.id ?? '' : ''))
      const execute = () => this.executeCommand(event, signal, context)
      return command?.execution === 'serial' ? await execute()
        : await this.controls.run(this.options.router.keyFor({ ...message, replyToMessageId: undefined }), execute)
    } catch (error) { return signal.aborted ? undefined : publicError(error) }
  }

  private async executeCommand(event: EventRecord, signal: AbortSignal, context?: MessageContext): Promise<TrackedReply | undefined> {
    const { id } = event
    const message = { ...event.message, replyToMessageId: undefined }
    const { auth, store, router, commands } = this.options
    const key = router.keyFor(message)
    if (store.getTask(id)) throw new BotError('COMMAND_CONFLICT', '该消息标识已用于任务，已拒绝重新解释为控制命令。')
    const existing = store.getCommand(id)
    if (existing && (!sameMessage(existing.message, message) || existing.routeKey !== key)) throw new BotError('COMMAND_CONFLICT', '命令标识与原请求不一致。')
    const command = commands.get(event.commandId ?? '')
    if (!command) auth.requireAdministrator(message)
    const commandAuth = command ? auth.forCommand(message, command, context?.source) : auth
    if (existing?.phase === 'done') { const item = store.getOutbox(id); return item && this.delivery.packet(item) }
    let record: CommandRecord = existing ?? { id, routeKey: key, message, replyAddress: context?.replyAddress,
      phase: 'pending', commandId: event.commandId, args: event.args }
    store.saveCommand(record)
    let result: string | CommandReply
    let permissions: readonly string[] = []
    try {
      if (!command) throw new BotError('COMMAND_UNKNOWN', '该命令未注册或已停用，请查看可用命令。')
      result = await command.execute({
        message, signal, context, requestId: id, args: record.args ?? '', pinnedTaskId: record.taskId, services: this.createServices(commandAuth),
        pinTask(taskId) {
          if (record.taskId && record.taskId !== taskId) throw new BotError('COMMAND_CONFLICT', '控制请求原先定位到其他任务。')
          record = { ...record, taskId }; store.saveCommand(record)
        },
        help: () => this.help(message),
      })
      permissions = [...command.permissions ?? [], ...(typeof result === 'string' ? [] : result.permissions ?? [])]
    } catch (error) {
      const usage = error instanceof BotError && error.code === 'USAGE' && command
        ? describeCommand(command, message, this.options, this.services.memory) : undefined
      result = usage && command ? `用法：${commands.render(command.id, usage.usage)}\n${publicError(error)}` : publicError(error)
    }
    const text = typeof result === 'string' ? result : result.text
    const files = typeof result === 'string' ? undefined : result.files
    const historyScope = typeof result === 'string' ? undefined : result.historyScope
    const item = store.enqueueOutbox({ id, routeKey: key, message, address: context?.replyAddress ?? record.replyAddress,
      taskId: record.taskId, files, historyScope, detail: typeof result === 'string' ? undefined : result.detail,
      detailCode: typeof result === 'string' ? undefined : result.detailCode,
      ownerWorkspace: typeof result === 'string' ? undefined : result.ownerWorkspace,
      text: files?.length && !text ? '' : this.delivery.format(text, router.currentSession(key)?.sessionId ?? '原会话', message),
      kind: 'command', state: 'ready', permissions })
    store.saveCommand({ ...record, permissions, phase: 'done' })
    return this.delivery.packet(item)
  }

  recoverOnce(channel: ChannelAdapter, signal: AbortSignal): Promise<void> { return this.recovery.recoverOnce(channel, signal) }
  startRecovery(channel: ChannelAdapter, signal: AbortSignal): Promise<void> { return this.recovery.startRecovery(channel, signal) }
}
