import type { ChatMessage, ReplyContent, ReplyFormatContext, TrackedReply } from '../contracts.js'
import type { TaskOutcome } from '../ports/backend.js'
import type { OutboxRecord, TaskRecord } from '../ports/repositories.js'
import type { ServiceDependencies } from './context.js'
import { taskLabel } from './task-ref.js'
import { FileService } from './files.js'
import { fileCode, OwnerFileService } from './owner-files.js'
import { BotError } from '../errors.js'
import { errorLabel } from '../ports/logging.js'
import type { CommandRegistry } from '../commands/registry.js'
import type { AuthorizationService } from '../authorization.js'
import { inputUnavailableText } from './interaction.js'
import { AnswerDetails } from './answer-details.js'

export class DeliveryService {
  readonly details: AnswerDetails
  constructor(private readonly options: ServiceDependencies, private readonly files: FileService,
    private readonly commands: Pick<CommandRegistry, 'get'>,
    private readonly help: (message: ChatMessage) => string) { this.details = new AnswerDetails(options) }

  private authorizationFor(item: OutboxRecord): AuthorizationService {
    const { auth, store } = this.options
    if (item.kind !== 'command') return auth
    const id = store.getCommand(item.id)?.commandId
    const command = id ? this.commands.get(id) : undefined
    if (command) return auth.forCommand(item.message, command)
    if (id && !id.startsWith('unknown:')) throw new BotError('COMMAND_UNKNOWN', '该命令已停用，不能继续投递旧回执。')
    auth.requireAdministrator(item.message)
    return auth
  }

  private filesFor(item: OutboxRecord, auth = this.authorizationFor(item)): FileService {
    return item.kind === 'command' ? new FileService(this.options.config, auth, this.options.fileStore, this.options.router) : this.files
  }

  private transfers(item: OutboxRecord, signal: AbortSignal, auth = this.authorizationFor(item)) {
    const files = this.filesFor(item, auth)
    if (item.ownerWorkspace) {
      return new OwnerFileService(this.options, files).transfer(item.message, item.ownerWorkspace, item.files ?? [], signal)
    }
    const workspace = item.taskId ? this.options.store.getTask(item.taskId)?.fileScope?.workspaceId : undefined
    return files.outputs(item.message, item.files ?? [], item.taskId ?? item.id, signal, workspace)
  }

  format(text: string, sessionId: string, message: ChatMessage, kind: ReplyFormatContext['kind'] = 'command'): string {
    return this.options.replies.policy(message).format(text, sessionId, { kind, chatType: message.chatType })
  }

  formatResult(task: TaskRecord, outcome: Exclude<TaskOutcome, { state: 'waiting' }>): ReplyContent {
    const answer = outcome.state === 'completed' ? this.details.reader(task.message)?.read(outcome.text, task.message.text, task.session.sessionId) : undefined
    let text = outcome.state === 'completed' ? answer?.text ?? outcome.text : outcome.state === 'cancelled'
      ? '该任务已停止。' : outcome.error.message
    if (task.inputUnavailable && outcome.state !== 'cancelled') text = `${inputUnavailableText}\n\n${text}`
    const currentKey = task.session.resumeKey ?? task.routeKey
    const active = this.options.router.currentSession(currentKey)
    if (active ? active.sessionId !== task.session.sessionId : this.options.store.getBinding(currentKey)?.state === 'reset') {
      text = `任务 ${taskLabel(task)}（原会话）的结果：\n` + text
    }
    if (task.ownerFiles && this.options.commandAllowed?.(task.message, 'owner.files')) {
      const results = outcome.state === 'completed' ? outcome.files : undefined
      const codes = (refs: readonly { id: string }[]) => refs.map(ref => this.options.commandLink('owner.files', fileCode(ref))).join('、')
      const links = []
      if (task.message.attachments?.length) links.push('原件 ' + codes(task.message.attachments))
      if (results?.length) links.push('本版结果 ' + codes(results))
      if (links.length) text = [...links, text].join('\n')
    }
    return answer ? { text, detail: answer.detail, detailCode: answer.detailCode }
      : { text: this.format(text, task.session.sessionId, task.message, outcome.state === 'completed' ? 'answer' : 'notice') }
  }

  enqueue(task: TaskRecord, outcome: TaskOutcome): OutboxRecord[] {
    const { store } = this.options
    task = store.getTask(task.requestId) ?? task
    const base = { routeKey: task.routeKey, taskId: task.requestId, message: task.message, address: task.replyAddress, state: 'ready' as const, permissions: ['task.read'] }
    if (outcome.state === 'waiting') {
      const interactions = outcome.interactions ?? (outcome.interaction ? [outcome.interaction] : [])
      if (interactions.length) return interactions.map(interaction => {
        const id = `${task.requestId}:interaction:${interaction.interactionId}`
        if (interaction.kind === 'input' && !this.options.commandAllowed?.(task.message, 'interaction.input')) {
          return store.enqueueOutbox({ ...base, id: id + ':unavailable', kind: 'notice',
            text: '任务需要补充信息，但当前聊天无法提交补充回答。' })
        }
        const saved = store.getInteraction(interaction.interactionId)
        const instruction = saved?.nativeApproval ? '仅批准这一次操作，请发送 ' + this.options.commandLink('interaction.input', interaction.interactionId + ' 确认') + '，拒绝时将「确认」换成「取消」。'
          : saved?.workspaceEdit ? '在当前私聊回复「确认」写入，或回复「取消」放弃。' : interaction.kind === 'approval'
          ? '当前 Bot 不提供手动审批入口，请检查后端审批配置。'
          : `回答：${this.options.commandLink('interaction.input', interaction.interactionId + ' 回答内容')}\n多个问题请用 JSON 对象按问题 ID 回答。`
        return store.enqueueOutbox({
          ...base, id, interactionId: interaction.interactionId,
          kind: 'interaction', text: `任务 ${taskLabel(task)} 等待回答。\n${Array.from(interaction.prompt).slice(0, 1000).join('')}\n\n${instruction}`,
        })
      })
      return [store.enqueueOutbox({ ...base, id: task.requestId + ':external-wait', kind: 'notice',
        text: '任务正在等待交互，请到 DSH 界面处理。' })]
    }
    // 原生会话只发取回入口。/result 和恢复投递均不自动发送文件。
    const files = !task.ownerFiles && outcome.state === 'completed' ? outcome.files : undefined
    const id = task.requestId + ':result'
    const item = store.getOutbox(id) ?? store.enqueueOutbox({ ...base, files, id, kind: 'result', ...this.formatResult(task, outcome) })
    if (files?.length && !this.options.replies.canSendFiles?.(task.message)) {
      if (item.state === 'ready') store.setOutboxState(item.id, 'blocked')
      return [store.enqueueOutbox({ ...base, id: task.requestId + ':file-notice', kind: 'notice',
        text: '任务已生成文件，但当前渠道尚未接入文件发送，请在 DSH 中查看。文件结果不会被记为已发送。' })]
    }
    return [item]
  }

  async canSend(item: OutboxRecord, recovering: boolean, signal: AbortSignal = new AbortController().signal): Promise<boolean> {
    const { store, router, replies } = this.options
    let auth: AuthorizationService
    try { auth = this.authorizationFor(item) }
    catch { store.setOutboxState(item.id, 'blocked'); return false }
    if (item.ownerWorkspace) {
      try { new OwnerFileService(this.options, this.files).check(item.message, item.ownerWorkspace) }
      catch { store.setOutboxState(item.id, 'blocked'); return false }
    }
    const task = item.taskId ? store.getTask(item.taskId) : undefined
    if (task?.ownerFiles && task.fileScope) {
      try { new OwnerFileService(this.options, this.files).check(item.message, task.fileScope.workspaceId) }
      catch { store.setOutboxState(item.id, 'blocked'); return false }
    }
    const routeMatches = item.routeKey === (task && item.kind !== 'command'
      ? router.taskKeyFor(item.message, task.session) : router.keyFor(item.message))
    if (!auth.allowed(item.message, item.permissions ?? (item.kind === 'command' ? ['help.read'] : ['task.read'])) || !routeMatches
      || (task && !auth.canContinue(item.message, task.session))
      || (item.historyScope && (!auth.allowed(item.message, ['history.read']) || (item.historyScope === 'all' && !auth.isOwner(item.message))))) {
      store.setOutboxState(item.id, 'blocked'); return false
    }
    if (item.kind === 'detail' || item.kind === 'page') {
      if (!task || !this.details.reader(item.message) || !auth.owns(task, item.message, item.routeKey)
        || router.workspaceFor(task.message) !== router.currentWorkspace(item.message)) {
        store.setOutboxState(item.id, 'blocked'); return false
      }
    }
    if (item.interactionId) {
      const interaction = store.getInteraction(item.interactionId)
      if (interaction?.state !== 'pending' || interaction.expiresAt <= Date.now()) {
        store.setOutboxState(item.id, 'expired'); return false
      }
      if (interaction.kind === 'input' && !this.options.commandAllowed?.(item.message, 'interaction.input')) {
        store.setOutboxState(item.id, 'blocked'); return false
      }
    }
    if (item.files?.length) {
      if (!item.address || !replies.canSendFiles?.(item.message)) { store.setOutboxState(item.id, 'blocked'); return false }
      try { await this.transfers(item, signal, auth) }
      catch (error) {
        if (signal.aborted) return false
        if (error instanceof BotError) store.setOutboxState(item.id, error.code === 'FILE_EXPIRED' ? 'expired' : 'blocked')
        else this.options.log.warn('文件信息暂不可用：' + errorLabel(error))
        return false
      }
      if (!auth.allowed(item.message, item.permissions ?? ['task.read'])) { store.setOutboxState(item.id, 'blocked'); return false }
    }
    const address = item.address
    if (!address) {
      if (recovering) { store.setOutboxState(item.id, 'blocked'); return false }
      return true
    }
    if (address.platform !== item.message.platform || address.botId !== item.message.botId
      || address.chatType !== item.message.chatType || address.chatId !== item.message.chatId || !address.messageId) {
      store.setOutboxState(item.id, 'blocked'); return false
    }
    const age = Date.now() - address.receivedAt
    const ttl = replies.policy(item.message).ttlMs
    if (!Number.isFinite(age) || age < 0 || (ttl !== undefined && age >= ttl)
      || (address.expiresAt !== undefined && (!Number.isFinite(address.expiresAt) || Date.now() >= address.expiresAt))) {
      store.setOutboxState(item.id, 'expired'); return false
    }
    if (recovering && replies.recoverable?.(item.message) === false) {
      store.setOutboxState(item.id, 'blocked'); return false
    }
    if (replies.available?.(item.message) === false) return false
    if (replies.canReply) {
      if (signal.aborted) return false
      try {
        const allowed = await replies.canReply(address, signal)
        if (signal.aborted) return false
        if (!allowed) {
          store.setOutboxState(item.id, 'expired'); return false
        }
      } catch (error) {
        if (signal.aborted) return false
        if (error instanceof BotError && error.code === 'REPLY_MISMATCH') {
          store.setOutboxState(item.id, 'blocked'); return false
        }
        return false
      }
    }
    return true
  }

  packet(item: OutboxRecord): TrackedReply | undefined {
    const { store } = this.options
    if (store.getOutbox(item.id)?.state !== 'ready') return
    // 旧帮助可能仍包含已撤权的命令。恢复或重放时按当前角色和部署重新生成。
    const isHelp = item.kind === 'command' && store.getCommand(item.id)?.commandId === 'help'
    const text = isHelp ? this.format(this.help(item.message), this.options.router.currentSession(item.routeKey)?.sessionId ?? '原会话', item.message) : item.text
    return {
      text,
      files: item.files,
      replyAddress: item.address,
      fileTransfers: signal => this.transfers(item, signal),
      sending: async signal => await this.canSend(item, false, signal) && store.claimOutbox(item.id),
      sent: receipt => store.transaction(() => {
        store.setOutboxState(item.id, 'sent')
        this.details.remember(item, receipt)
      }),
      uncertain: () => { if (store.getOutbox(item.id)?.state === 'sending') store.setOutboxState(item.id, 'unknown') },
    }
  }
}
