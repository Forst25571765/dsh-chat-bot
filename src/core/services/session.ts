import type { ChatMessage, MessageContext } from '../contracts.js'
import { BotError } from '../errors.js'
import type { ServiceDependencies } from './context.js'
import { taskRef } from './task-ref.js'
import type { BackendSession } from '../ports/backend.js'

export async function assertSessionIdle({ gateway, store }: ServiceDependencies,
  session: BackendSession, signal: AbortSignal, allowMissing = false): Promise<void> {
  try {
    for (const task of store.pendingTasksForSession(session.sessionId)) {
      const snapshot = await gateway.getTask(taskRef(task), signal)
      if (['queued', 'running', 'waiting'].includes(snapshot.state)) {
        throw new BotError('SESSION_BUSY', '该会话仍有任务，请等它完成或停止后再切换。')
      }
    }
    if (await gateway.isSessionBusy(session, signal)) {
      throw new BotError('SESSION_BUSY', '该会话仍有任务，请等它完成或停止后再切换。')
    }
  } catch (error) {
    if (allowMissing && error instanceof BotError && ['SESSION_MISSING', 'WORKSPACE_MISSING'].includes(error.code)) return
    throw error
  }
}

export class SessionService {
  constructor(private readonly options: ServiceDependencies) {}

  async startNew(message: ChatMessage, requestId: string, signal: AbortSignal, context?: MessageContext): Promise<string> {
    const { auth, config, router, store } = this.options
    const actor = auth.require(message, 'session.reset')
    const mode = auth.policy(message)?.groupSessionMode ?? config.groupSessionMode
    if (message.chatType === 'group' && mode === 'shared' && !router.routeFor(message).memberId && !actor.administrator) {
      throw new BotError('ADMIN_REQUIRED', '共享群会话仅允许管理员开启新会话。')
    }
    if (context?.routeBusy || store.hasPendingReplies(router.keyFor(message))) {
      throw new BotError('SESSION_BUSY', '当前聊天有运行、排队或待发送的消息，请稍后再开启新会话。')
    }
    await router.reset(message, requestId, signal, session => assertSessionIdle(this.options, session, signal, session.resumedBy !== undefined))
    return '已切换到新会话。下一条普通消息会创建新的 DSH Session，旧会话历史保留。'
  }
}
