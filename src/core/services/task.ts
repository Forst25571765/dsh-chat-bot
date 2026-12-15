import type { ChatMessage, MessageContext, ReplyAddress, ReplyContent, TrackedReply } from '../contracts.js'
import { BotError, publicError } from '../errors.js'
import { requestIdFor } from '../session-router.js'
import { errorLabel } from '../ports/logging.js'
import type { TaskOutcome, TaskSnapshot } from '../ports/backend.js'
import type { TaskRecord } from '../ports/repositories.js'
import type { ServiceDependencies } from './context.js'
import type { DeliveryService } from './delivery.js'
import type { MemoryService } from './memory.js'
import { taskLabel, taskRef } from './task-ref.js'
import type { FileService } from './files.js'
import { sameFileRefs } from '../ports/files.js'
import { KeyedQueue } from '../queue.js'

export class TaskService {
  private readonly submissions = new KeyedQueue()

  constructor(private readonly options: ServiceDependencies, private readonly delivery: DeliveryService, private readonly memory: MemoryService, private readonly files: FileService) {}

  private commandScope(message: ChatMessage): (task: TaskRecord) => boolean {
    const { auth, router } = this.options
    const commandWorkspace = router.workspaceFor(message)
    const currentWorkspace = router.currentWorkspace(message)
    const native = router.selectedNative(message)
    const fileWorkspace = native ? native.native?.workspaceId : currentWorkspace
    return task => {
      // /resume 可以跨工作区续聊普通会话。附件任务须同时匹配命令接收时和执行时的工作区。
      const { route } = task.session
      if (task.ownerFiles && (task.fileScope?.workspaceId !== fileWorkspace
        || route.workspaceId !== commandWorkspace || commandWorkspace !== currentWorkspace)) return false
      if (route.attachmentMessageId !== undefined &&
        (route.workspaceId !== commandWorkspace || route.workspaceId !== currentWorkspace)) return false
      return auth.owns(task, message, router.taskKeyFor(message, task.session))
    }
  }

  private owned(message: ChatMessage, task: TaskRecord, permission = 'task.read'): TaskRecord {
    const { auth, store } = this.options
    auth.require(message, permission)
    const saved = store.getTask(task.requestId)
    const inScope = this.commandScope(message)
    if (!saved || !inScope(saved)) {
      throw new BotError('TASK_MISSING', '没有找到你在当前聊天中的任务。')
    }
    return saved
  }

  lookup(message: ChatMessage, id?: string, pinnedTaskId?: string): TaskRecord {
    return this.find(message, id, pinnedTaskId, 'task.read')
  }

  lookupForStop(message: ChatMessage, id?: string, pinnedTaskId?: string): TaskRecord {
    return this.find(message, id, pinnedTaskId, 'task.stop')
  }

  private find(message: ChatMessage, id: string | undefined, pinnedTaskId: string | undefined, permission: string): TaskRecord {
    const { auth, store, router } = this.options
    auth.require(message, permission)
    if (pinnedTaskId) {
      const task = store.getTask(pinnedTaskId)
      if (!task) throw new BotError('TASK_MISSING', '没有找到你在当前聊天中的任务。')
      return this.owned(message, task, permission)
    }
    const candidates = [...new Map([...router.taskKeysFor(message).flatMap(key => store.tasksForRoute(key)),
      ...(store.attachmentTasksFor?.(message) ?? [])].map(task => [task.requestId, task])).values()]
      .filter(this.commandScope(message))
    const matches = id ? candidates.filter(task => task.requestId === id || task.requestId.endsWith(id))
      : candidates.sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0))
    if (!matches.length) throw new BotError('TASK_MISSING', '没有找到你在当前聊天中的任务。')
    if (id && matches.length > 1) throw new BotError('TASK_AMBIGUOUS', '任务 ID 不唯一，请使用完整 ID。')
    return matches[0]!
  }

  private async snapshot(message: ChatMessage, task: TaskRecord, signal: AbortSignal, permission = 'task.read'): Promise<TaskSnapshot> {
    return this.options.gateway.getTask(taskRef(this.owned(message, task, permission)), signal)
  }

  private description(message: ChatMessage, task: TaskRecord, snapshot: TaskSnapshot): string {
    const states = { queued: '排队中', running: '运行中', waiting: '等待回答', completed: '已完成', cancelled: '已停止', failed: '失败' }
    let text = `任务 ${taskLabel(task)}：${states[snapshot.state]}。`
    if (snapshot.state === 'completed' && this.options.commandAllowed?.(message, 'task.result') !== false) {
      text += `\n取回结果：${this.options.commandLink('task.result', taskLabel(task))}`
    }
    if (snapshot.state === 'waiting') text += '\n' + this.delivery.enqueue(task, snapshot).map(item => item.text).join('\n\n')
    return text
  }

  async status(message: ChatMessage, task: TaskRecord, signal: AbortSignal): Promise<string> {
    return this.description(message, task, await this.snapshot(message, task, signal))
  }

  async stop(message: ChatMessage, task: TaskRecord, signal: AbortSignal, address?: ReplyAddress): Promise<string> {
    task = this.owned(message, task, 'task.stop')
    const snapshot = await this.snapshot(message, task, signal, 'task.stop')
    task = this.owned(message, task, 'task.stop')
    if (!['queued', 'running', 'waiting'].includes(snapshot.state)) return this.description(message, task, snapshot)
    if (address) this.options.store.saveTask({ ...this.options.store.getTask(task.requestId)!, replyAddress: address })
    await this.options.gateway.cancelTask(taskRef(task), signal)
    return `已请求停止任务 ${taskLabel(task)}。`
  }

  async result(message: ChatMessage, task: TaskRecord, signal: AbortSignal): Promise<string | ReplyContent> {
    task = this.owned(message, task)
    const snapshot = await this.snapshot(message, task, signal)
    if (['queued', 'running', 'waiting'].includes(snapshot.state)) return this.description(message, task, snapshot)
    const item = this.delivery.enqueue(task, snapshot as TaskOutcome)[0]!
    if (item.state === 'ready') this.options.store.setOutboxState(item.id, 'blocked')
    // 显式取回结果时用完整的宿主回答重新排版，旧回执可能已截短。
    const body = snapshot.state === 'completed' && item.kind === 'result' ? this.delivery.formatResult(task, snapshot) : { text: item.text }
    const text = `任务 ${taskLabel(task)}：\n${body.text}`
    return item.files?.length || body.detail ? { ...body, text, files: item.files } : text
  }

  async execute(message: ChatMessage, signal: AbortSignal, context?: MessageContext, inputText = message.text): Promise<string | TrackedReply | undefined> {
    const { auth, config, router, gateway, store, log } = this.options
    auth.require(message, 'chat.submit', context?.source)
    const requestId = requestIdFor(message)
    if (store.getCommand(requestId)) return '该消息标识已用于控制命令，已拒绝重新解释为任务。'
    const previous = store.getTask(requestId)
    if (previous) {
      if (previous.message.senderId !== message.senderId || previous.message.text !== message.text
        || previous.message.replyToMessageId !== message.replyToMessageId
        || !sameFileRefs(previous.message.attachments, message.attachments)) return '消息标识与原任务不一致，已拒绝处理。'
      const result = store.getOutbox(requestId + ':result')
      if (result && result.state !== 'ready') return
      if (!auth.owns(previous, message, router.taskKeyFor(message, previous.session))) return '原消息属于另一会话范围，请查询原任务或发送新的消息。'
      if (result) return this.delivery.packet(result)
    }
    const timeout = AbortSignal.timeout(config.timeoutMs)
    const operationSignal = AbortSignal.any([signal, timeout])
    const route = router.routeFor(message)
    try {
      const submit = async () => {
        operationSignal.throwIfAborted()
        auth.require(message, 'chat.submit', context?.source)
        const native = store.getEvent(requestId)?.nativeFiles
        if (native) {
          auth.require(message, 'owner.files')
          const active = router.selectedNative(message)
          if (!config.ownerNative || active?.sessionId !== native.sessionId || active.native?.workspaceId !== native.scope.workspaceId
            || !router.workspaceAllowed(message, native.scope.workspaceId)) {
            throw new BotError('SESSION_CHANGED', '文件所属工作区或原生会话已切换，请重新发送。')
          }
        }
        let refs = native?.inputs ?? message.attachments ?? []
        if (route.attachmentMessageId !== undefined && !refs.length) {
          const original = router.quotedEvent(message)
          if (original?.kind !== 'task' || !original.message.attachments?.length) {
            throw new BotError('FILE_REFERENCE_MISSING', '当前聊天找不到被引用的附件消息，请回复最初发送附件的消息。')
          }
          refs = original.message.attachments
        }
        const inputFiles = refs.length ? await this.files.inputs(message, refs, operationSignal) : undefined
        if (inputFiles?.length && (!gateway.fileSupport?.input || (gateway.fileSupport.acceptedMediaTypes
          && inputFiles.some(file => !gateway.fileSupport!.acceptedMediaTypes!.includes(file.mediaType))))) {
          throw new BotError('FILE_INPUT_UNAVAILABLE', '当前 DSH 未接入此类文件处理能力，附件尚未提交。')
        }
        const session = previous?.session ?? await router.getOrCreate(message, operationSignal)
        auth.requireResumeAccess(message, session)
        if (native && (native.sessionId !== session.sessionId || native.scope.workspaceId !== session.native?.workspaceId)) {
          throw new BotError('SESSION_CHANGED', '文件所属会话已切换，请重新发送。')
        }
        const workspaceId = session.native ? session.native.workspaceId : session.route.workspaceId
        const referenceFacts = !workspaceId || (session.route.attachmentMessageId !== undefined && message.chatType === 'group')
          ? undefined : previous?.referenceFacts ?? this.memory.references(message, workspaceId)
        return gateway.submitTask({ session, message, requestId, replyAddress: context?.replyAddress,
          ownerFiles: native ? true : undefined, referenceFacts, inputFiles,
          fileScope: native?.scope ?? this.files.scopeFor(message, session.route.workspaceId), inputText: previous?.inputText ?? inputText }, operationSignal)
      }
      // DSH 的 next-turn 队列每回合只取一条输入；这里只串行提交，等待和回复按请求分别处理。
      const task = route.attachmentMessageId === undefined ? await submit()
        : await this.submissions.run(router.keyFor(message), submit)
      const outcome = await gateway.waitForTask(task, operationSignal)
      if (signal.aborted) return
      return this.delivery.enqueue(store.getTask(requestId)!, outcome).map(item => this.delivery.packet(item)).find(Boolean)
    } catch (error) {
      if (signal.aborted) return
      log.error('后端消息处理失败：' + errorLabel(error))
      const text = timeout.aborted
        ? auth.isAdministrator(message)
          ? `等待结果超时，任务可能仍在运行。可用 ${this.options.commandLink('task.status')} 查询，完成后会在回复上下文有效时自动回传；也可用 ${this.options.commandLink('task.result')} 取回结果。`
          : '等待回复超时，任务可能仍在处理；完成后会在回复上下文有效时回传，必要时请联系 Bot 主人检查宿主任务。'
        : publicError(error)
      const task = store.getTask(requestId)
      if (!task) return text
      return this.delivery.packet(store.enqueueOutbox({
        id: requestId + (timeout.aborted ? ':timeout' : ':error-notice'), routeKey: task.routeKey,
        taskId: requestId, message, address: context?.replyAddress ?? task.replyAddress, text, kind: 'notice', state: 'ready', permissions: ['task.read'],
      }))
    }
  }
}
