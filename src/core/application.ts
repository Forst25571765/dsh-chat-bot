import type { ChannelAdapter, ChatMessage, MessageContext, MessageHandler, TrackedReply } from './contracts.js'
import { BotError, publicError } from './errors.js'
import { KeyedQueue } from './queue.js'
import { requestIdFor } from './session-router.js'
import type { CommandRegistry, CommandReply } from './commands/registry.js'
import type { CommandContext } from './commands/types.js'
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
import { sameFileRefs } from './ports/files.js'

export interface BotApplicationOptions extends Omit<ServiceDependencies, 'commandLink'> {
  readonly commands: CommandRegistry<CommandContext>
}

function sameMessage(left: ChatMessage, right: ChatMessage): boolean {
  return requestIdFor(left) === requestIdFor(right) && left.senderId === right.senderId && left.text === right.text
    && left.replyToMessageId === right.replyToMessageId
    && sameFileRefs(left.attachments, right.attachments)
}

/** 业务入口仅协调核心服务，平台规则和具体宿主由接口注入。 */
export class BotApplication {
  readonly handler: MessageHandler
  readonly services: CommandContext['services']
  readonly delivery: DeliveryService
  readonly recovery: RecoveryService
  private readonly controls = new KeyedQueue()
  private readonly historyChoices: HistoryChoices = new Map()

  constructor(readonly options: BotApplicationOptions) {
    options.store.bindBotIdentity(options.auth.botId, options.auth.identities())
    options.router.setModeResolver(message => options.auth.modeFor(message))
    const dependencies: ServiceDependencies = { ...options, commandLink: (id, args) => options.commands.render(id, args),
      commandAllowed: (message, id) => this.commandAllowed(message, id) }
    const files = new FileService(options.config, options.auth, options.fileStore)
    this.delivery = new DeliveryService(dependencies, files, options.commands)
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

  private createServices(auth: ServiceDependencies['auth'], files = new FileService(this.options.config, auth, this.options.fileStore)): CommandContext['services'] {
    const dependencies: ServiceDependencies = { ...this.options, auth, commandLink: (id, args) => this.options.commands.render(id, args),
      commandAllowed: (message, id) => this.commandAllowed(message, id) }
    const memory = new MemoryService(dependencies)
    return { memory, files, sessions: new SessionService(dependencies), history: new HistoryService(dependencies, this.historyChoices),
      tasks: new TaskService(dependencies, this.delivery, memory, files),
      interactions: new InteractionService(dependencies) }
  }

  isControlMessage(message: ChatMessage): boolean {
    const event = this.options.store.getEvent(requestIdFor(message))
    if (event?.kind === 'task') return false
    const parsed = this.options.commands.parse(message.text)
    const command = event?.commandId ? this.options.commands.get(event.commandId) : parsed.kind === 'command' ? parsed.command : undefined
    return (event?.kind === 'command' || parsed.kind === 'command') && command?.execution !== 'serial'
  }

  isAttachmentDiscussion(message: ChatMessage): boolean {
    return this.options.commands.parse(message.text).kind === 'text'
      && this.options.router.routeFor(message).attachmentMessageId !== undefined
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
      const parsed = commands.parse(message.text)
      if (parsed.kind === 'command' && message.attachments?.length) throw new BotError('FILE_COMMAND', '系统命令暂不接收附件，请将文件作为普通任务发送。')
      const previousTask = store.getTask(id)
      const previousCommand = store.getCommand(id)
      if (previousTask && parsed.kind === 'command' && !sameMessage(previousTask.message, message)) return '该消息标识已用于任务，已拒绝重新解释为控制命令。'
      if (previousCommand && parsed.kind === 'text' && !sameMessage(previousCommand.message, message)) return '该消息标识已用于控制命令，已拒绝重新解释为任务。'
      const proposed: EventRecord = parsed.kind === 'text' ? { id, message, kind: 'task', inputText: parsed.text }
        : { id, message, kind: 'command', commandId: parsed.command?.id ?? 'unknown:' + parsed.name, args: parsed.args }
      const event = store.admitEvent(proposed)
      if (!sameMessage(event.message, message)) throw new BotError('EVENT_CONFLICT', '消息标识与原请求不一致，已拒绝处理。')
      if (event.kind === 'task') return await this.services.tasks.execute(message, signal, context, event.inputText ?? message.text)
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
        help: () => commands.help((_required, candidate) => auth.commandAllowed(message, candidate)),
      })
      permissions = command.permissions ?? []
    } catch (error) {
      result = error instanceof BotError && error.code === 'USAGE' && command
        ? `用法：${commands.render(command.id)}${command.usage ? ' ' + command.usage : ''}\n${publicError(error)}` : publicError(error)
    }
    const text = typeof result === 'string' ? result : result.text
    const files = typeof result === 'string' ? undefined : result.files
    const historyScope = typeof result === 'string' ? undefined : result.historyScope
    const item = store.enqueueOutbox({ id, routeKey: key, message, address: context?.replyAddress ?? record.replyAddress,
      taskId: record.taskId, files, historyScope, text: this.delivery.format(text, router.currentSession(key)?.sessionId ?? '原会话', message),
      kind: 'command', state: 'ready', permissions })
    store.saveCommand({ ...record, permissions, phase: 'done' })
    return this.delivery.packet(item)
  }

  recoverOnce(channel: ChannelAdapter, signal: AbortSignal): Promise<void> { return this.recovery.recoverOnce(channel, signal) }
  startRecovery(channel: ChannelAdapter, signal: AbortSignal): Promise<void> { return this.recovery.startRecovery(channel, signal) }
}
