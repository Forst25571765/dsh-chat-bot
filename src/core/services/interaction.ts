import type { ChatMessage, ReplyAddress } from '../contracts.js'
import type { ServiceDependencies } from './context.js'
import { BotError } from '../errors.js'
import { taskRef } from './task-ref.js'

export const inputUnavailableText = '当前聊天无法提交补充回答，本次补充请求已结束。'

export class InteractionService {
  constructor(private readonly options: ServiceDependencies) {}

  workspaceEditReply(message: ChatMessage): string | undefined {
    const text = message.text.trim()
    if (message.chatType !== 'direct' || (text !== '确认' && text !== '取消')) return
    const { store, router, auth } = this.options
    const key = router.keyFor(message)
    const session = router.currentSession(key)
    if (!session || session.route.workspaceId !== router.currentWorkspace(message)
      || !auth.allowed(message, ['workspace.edit', 'interaction.answer'])) return
    const pending = store.pendingTasksForSession(session.sessionId)
      .filter(task => !task.cancelRequested && auth.owns(task, message, router.taskKeyFor(message, task.session)))
      .flatMap(task => store.interactionsForTask(task.requestId).filter(item => item.workspaceEdit && item.turn === task.turn
        && item.state === 'pending' && item.expiresAt > Date.now()))
    if (pending.length === 1) return pending[0]!.id + ' ' + text
  }

  private previewSent(taskId: string, interactionId: string): boolean {
    return this.options.store.getOutbox(taskId + ':interaction:' + interactionId)?.state === 'sent'
  }

  target(message: ChatMessage, interactionId: string) {
    const { auth, store, router } = this.options
    auth.require(message, 'interaction.answer')
    const interaction = store.getInteraction(interactionId)
    const task = interaction && store.getTask(interaction.taskId)
    if (!interaction || !task || !auth.owns(task, message, router.taskKeyFor(message, task.session))) {
      throw new BotError('INTERACTION_MISMATCH', '交互不存在或不属于你在当前聊天中的任务。')
    }
    if (interaction.nativeApproval) {
      auth.require(message, 'owner.files')
      if (!task.confirmTools || router.selectedNative(message)?.sessionId !== task.session.sessionId
        || !this.previewSent(task.requestId, interaction.id)) {
        throw new BotError('NATIVE_APPROVAL', '请在收到完整的操作预览后，在原会话确认。')
      }
    }
    if (interaction.workspaceEdit) {
      auth.require(message, 'workspace.edit')
      if (router.currentWorkspace(message) !== task.session.route.workspaceId
        || router.currentSession(router.keyFor(message))?.sessionId !== task.session.sessionId) {
        throw new BotError('WORKSPACE_SCOPE', '工作区或会话已改变，请重新发起修改。')
      }
      if (!this.previewSent(task.requestId, interaction.id)) throw new BotError('WORKSPACE_EDIT_PREVIEW', '请等待本次修改预览送达。')
    }
    return { task, interaction }
  }

  async answer(message: ChatMessage, requestId: string, interactionId: string, answer: { kind: 'approval'; approved: boolean } | { kind: 'input'; text: string },
    signal: AbortSignal, address?: ReplyAddress, pinnedTaskId?: string): Promise<string> {
    const { task, interaction } = this.target(message, interactionId)
    if (pinnedTaskId && task.requestId !== pinnedTaskId) throw new BotError('INTERACTION_MISMATCH', '控制请求原先定位到其他任务。')
    if (address) this.options.store.saveTask({ ...task, replyAddress: address })
    await this.options.gateway.respondToInteraction(taskRef(task), { ...answer, interactionId: interaction.id, requestId }, signal)
    if (interaction.workspaceEdit && answer.kind === 'input') {
      if (answer.text.trim() === '确认') return '已确认，等待 DSH 返回写入结果。'
      if (answer.text.trim() === '取消') return '已取消这次修改。'
    }
    return this.options.commandAllowed?.(message, 'task.status') === false ? '回答已提交。'
      : `回答已提交，可用 ${this.options.commandLink('task.status')} 查询后续状态。`
  }
}
