import type { ChatMessage, MessageContext, ReplyContent } from '../contracts.js'
import { BotError } from '../errors.js'
import { errorLabel } from '../ports/logging.js'
import type { TaskRecord } from '../ports/repositories.js'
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

const historyLimit = 3
const listPageSize = 10

function excerpt(text: string, limit: number): string {
  const chars = Array.from(text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim())
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : chars.join('')
}

function answerExcerpt(task: TaskRecord): string {
  const outcome = task.outcome
  switch (outcome?.state) {
    case 'completed': return excerpt(outcome.text, 100) || (outcome.files?.length ? '已生成文件' : '已完成')
    case 'failed': return '失败：' + excerpt(outcome.error.message, 80)
    case 'cancelled': return '已停止'
    case 'waiting': return '等待回答'
    default: return task.phase === 'finished' ? excerpt(task.reply?.text ?? '', 100) || '已结束' : '尚无最终结果'
  }
}

export class SessionService {
  constructor(private readonly options: ServiceDependencies) {}

  workspace(message: ChatMessage, args: string): string {
    const { auth, router } = this.options
    auth.require(message, 'workspace.select')
    const list = /^list(?:\s+(\d+))?$/u.exec(args || 'list')
    if (list) {
      const choices = router.availableWorkspaces()
      const current = router.workspaceFor(message)
      const title = choices.find(item => item.id === current)?.title ?? '工作区已失效'
      const page = Number(list[1] ?? 1)
      const pages = Math.max(1, Math.ceil(choices.length / listPageSize))
      if (page < 1 || page > pages) throw new BotError('USAGE', '工作区列表页码范围为 1 到 ' + pages + '。')
      const shown = choices.slice((page - 1) * listPageSize, page * listPageSize)
      return ['当前工作区：' + excerpt(title, 80), pages > 1 ? '可用工作区（第 ' + page + '/' + pages + ' 页）' : '可用工作区：',
        ...shown.map(item => excerpt(item.title, 80) + ' (' + item.id + ')'),
        ...(page < pages ? ['下一页：' + this.options.commandLink('workspace.select', 'list ' + (page + 1))] : []),
        '切换：' + this.options.commandLink('workspace.select', 'use 工作区名或ID')].join('\n')
    }
    const name = /^use\s+(.+)$/u.exec(args)?.[1]?.trim()
    if (!name) throw new BotError('USAGE', '请选择工作区操作。use 需要工作区名或 ID，rename 需要新名称。')
    return '已切换到工作区：' + router.selectWorkspace(message, name) + '。'
  }

  private selectedWorkspace(message: ChatMessage): { id: string; title: string } {
    const { router } = this.options
    const id = router.workspaceFor(message)
    const workspace = router.availableWorkspaces().find(item => item.id === id)
    if (!workspace) throw new BotError('WORKSPACE_MISSING', '当前工作区已失效，请从列表中重新选择。')
    return workspace
  }

  async renameWorkspace(message: ChatMessage, title: string, signal: AbortSignal): Promise<ReplyContent> {
    const { auth, gateway } = this.options
    auth.require(message, 'workspace.select')
    auth.require(message, 'workspace.rename')
    if (!title.trim() || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(title) || Array.from(title).length > 80) {
      throw new BotError('USAGE', '请提供 1 到 80 个字符的单行工作区名称。')
    }
    const current = this.selectedWorkspace(message)
    if (!gateway.renameWorkspace) throw new BotError('WORKSPACE_UNAVAILABLE', '当前后端未提供工作区改名功能。')
    const saved = await gateway.renameWorkspace(current.id, title.trim(), signal)
    return { text: '工作区名称已保存：' + saved + '（' + current.id + '）', permissions: ['workspace.rename'] }
  }

  async workspaceSummary(message: ChatMessage, signal: AbortSignal): Promise<ReplyContent> {
    const { auth, gateway, router, store } = this.options
    auth.require(message, 'workspace.select')
    const permissions = ['workspace.summary', 'task.read']
    for (const permission of permissions) auth.require(message, permission)
    const current = this.selectedWorkspace(message)
    const tasks = [...router.taskKeysFor(message).flatMap(key => store.tasksForRoute(key, { senderId: message.senderId, limit: historyLimit })),
      ...(store.attachmentTasksFor?.(message) ?? [])]
      .filter(task => (task.session.native ? task.session.native.workspaceId : task.session.route.workspaceId) === current.id
        && auth.owns(task, message, router.taskKeyFor(message, task.session)))
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)).slice(0, historyLimit)
    const lines = ['工作区摘要：' + excerpt(current.title, 80), tasks.length ? '最近的私聊问答' : '本私聊暂无问答记录。']
    for (const task of tasks) {
      const question = excerpt(task.inputText ?? task.message.text, 60) || '附件问题'
      lines.push('• ' + question + '\n  ' + answerExcerpt(task))
    }
    if (auth.allowed(message, ['workspace.summary.native'])) {
      permissions.push('workspace.summary.native')
      try {
        const topics = await gateway.workspaceTopics?.(current.id, historyLimit, signal)
        if (!topics) lines.push('当前宿主未提供 DSH 会话标题。')
        else if (topics.length) lines.push('最近的 DSH 会话', ...topics.map(title => '• ' + excerpt(title, 72)))
        else lines.push('此工作区暂无 DSH 原生会话记录。')
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof BotError && error.code === 'WORKSPACE_MISSING') throw error
        this.options.log.warn('读取 DSH 会话标题失败：' + errorLabel(error))
        lines.push('暂时无法读取 DSH 会话标题。')
      }
    }
    return { text: lines.join('\n'), permissions }
  }

  async startNew(message: ChatMessage, requestId: string, signal: AbortSignal, context?: MessageContext) {
    const { auth, config, gateway, router, store } = this.options
    const actor = auth.require(message, 'session.reset')
    const mode = auth.policy(message)?.groupSessionMode ?? config.groupSessionMode
    if (message.chatType === 'group' && mode === 'shared' && !router.routeFor(message).memberId && !actor.administrator) {
      throw new BotError('ADMIN_REQUIRED', '共享群会话仅允许管理员开启新会话。')
    }
    const hasPendingReplies = () => router.taskKeysFor(message).some(key => store.hasPendingReplies(key))
    if (context?.routeBusy || hasPendingReplies()) {
      throw new BotError('SESSION_BUSY', '当前聊天有运行、排队或待发送的消息，请稍后再开启新会话。')
    }
    const checkIdle = async (session: BackendSession) => {
      try {
        await assertSessionIdle(this.options, session, signal, session.resumedBy !== undefined)
      } catch (error) {
        // 会话迁移也会报 SESSION_MISSING，不能仅据此丢弃原绑定。
        if (!(error instanceof BotError && error.code === 'SESSION_MISSING')) throw error
        if (!await gateway.isSessionDeleted?.(session, signal)) throw error
        if (store.pendingTasksForSession(session.sessionId).length || hasPendingReplies()) {
          throw new BotError('SESSION_BUSY', '原会话还有未完成的任务或待发送的回复，暂时无法重置。')
        }
      }
    }
    if (config.ownerNative && message.chatType === 'direct' && auth.isOwner(message)) {
      const route = router.routeFor(message)
      const check = () => {
        auth.require(message, 'session.reset')
        auth.require(message, 'session.resume')
        if (!auth.isOwner(message) || router.currentWorkspace(message) !== route.workspaceId
          || !router.workspaceAllowed(message, route.workspaceId) || hasPendingReplies()) {
          throw new BotError('SESSION_CHANGED', '聊天状态、工作区或权限已变化，请稍后重试。')
        }
      }
      const selected = await router.resume(message, requestId, signal, async current => {
        check()
        if (current) await checkIdle(current)
        if (!gateway.createNativeSession) throw new BotError('NATIVE_UNAVAILABLE', '当前宿主不支持新建原生 DSH 会话。')
        check()
        const session = await gateway.createNativeSession({ route, presetId: config.presetId }, message.senderId, signal)
        check()
        auth.requireResumeAccess(message, session)
        return session
      })
      const title = gateway.workspaceTitle?.(route.workspaceId) ?? route.workspaceId
      return { text: `已在工作区「${title}」创建并切换到原生 DSH 新会话，可使用该项目的工具。\nID ${selected.sessionId}`,
        permissions: ['session.resume'], historyScope: 'all' as const }
    }
    await router.reset(message, requestId, signal, checkIdle)
    return '已切换到新会话。下一条普通消息会创建新的 DSH Session，已保存的任务记录会保留。'
  }
}
