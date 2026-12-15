import type { ChatMessage, ReplyAddress, ReplyReceipt } from '../contracts.js'
import type { OutboxRecord } from '../ports/repositories.js'
import type { ServiceDependencies } from './context.js'
import { BotError } from '../errors.js'
import { requestIdFor } from '../session-router.js'
import { taskRef } from './task-ref.js'

// 沿用引用键前缀，使旧版已发出的摘要和分页消息也能打开详细摘要。
function referenceKey(message: ChatMessage, id: string): string {
  return JSON.stringify(['answer-page', message.platform, message.botId, message.chatType,
    message.chatId, message.threadId ?? '', message.senderId, id])
}

export class AnswerDetails {
  constructor(private readonly options: ServiceDependencies) {}

  reader(message: ChatMessage) {
    return this.options.replies.policy(message).reader?.(message.chatType)
  }

  remember(item: OutboxRecord, receipt?: ReplyReceipt | void): void {
    if (!item.taskId || (!item.detail && item.kind !== 'detail' && item.nextOffset === undefined)) return
    const { store } = this.options
    const { message } = item
    const refs = new Set(receipt?.referenceIds)
    if (item.detail && item.detailCode) refs.add('brief:' + item.detailCode)
    for (const ref of refs) {
      const id = referenceKey(message, ref)
      const existing = store.getReplyContext(id)
      if (existing) {
        // 回复上下文不可覆盖。相同索引指向不同回执时停用该索引，保留其他定位方式。
        if (existing.data !== item.id) store.putReplyContext({ ...existing, id: id + ':conflict' })
        continue
      }
      store.putReplyContext({ id, platform: message.platform, accountId: message.botId, chatId: message.chatId,
        messageId: item.id, receivedAt: Date.now(), data: item.id })
    }
  }

  private lookup(message: ChatMessage, ref?: string): string | undefined {
    if (!ref) return
    const { store } = this.options
    const id = referenceKey(message, ref)
    const entry = store.getReplyContext(id)
    if (entry && !store.getReplyContext(id + ':conflict')) return entry.data
  }

  async expand(message: ChatMessage, address: ReplyAddress | undefined, signal: AbortSignal): Promise<OutboxRecord> {
    const { auth, store, router, gateway } = this.options
    auth.require(message, 'task.read')
    const id = requestIdFor(message)
    const existing = store.getOutbox(id)
    if (existing) return existing
    const reader = this.reader(message)
    if (!reader) throw new BotError('ANSWER_UNAVAILABLE', '当前聊天未启用详细摘要。')
    const quoted = this.lookup(message, message.quotedReplyId)
    const code = reader.expandCode?.(message)
    const numbered = code && this.lookup(message, 'brief:' + code)
    const reference = quoted && numbered && quoted !== numbered ? undefined : quoted ?? numbered
    const previous = reference ? store.getOutbox(reference) : undefined
    const task = previous?.taskId ? store.getTask(previous.taskId) : undefined
    if (previous?.state !== 'sent' || !task
      || router.workspaceFor(task.message) !== router.currentWorkspace(message)
      || !auth.owns(task, message, router.taskKeyFor(message, task.session))) {
      throw new BotError('ANSWER_REFERENCE', reader.expandHint ?? `请在原工作区回复那条带「${reader.expand}」提示的消息。`)
    }
    let text = previous.detail
    if (previous.kind === 'detail') {
      text = '这条已是详细摘要，全文可在 DSH 原会话查看。'
    } else if (!text && previous.nextOffset !== undefined) {
      const outcome = task.outcome ?? await gateway.getTask(taskRef(task), signal)
      if (outcome.state !== 'completed') throw new BotError('ANSWER_UNAVAILABLE', '这条回答的全文暂时无法读取。')
      const answer = reader.read(outcome.text, task.message.text, task.session.sessionId)
      text = answer.detail ?? answer.text
    }
    if (!text) throw new BotError('ANSWER_REFERENCE', '这条回复没有可展开的详细摘要。')
    return store.enqueueOutbox({ id, message, address, taskId: task.requestId, routeKey: task.routeKey,
      text, kind: 'detail', state: 'ready', permissions: ['task.read'] })
  }
}
