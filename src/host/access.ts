import { BotError } from '../core/errors.js'
import type { AuthorizationService } from '../core/authorization.js'
import type { ChatMessage } from '../core/contracts.js'
import type { BackendSession, ConversationRoute } from '../core/ports/backend.js'
import type { BotRepository, OwnerPermissionMode, TaskRecord } from '../core/ports/repositories.js'
import type { HostAgent, HostControlContext } from './interactions.js'
import { shouldConfirmTool } from './interactions.js'
import { attachmentReadTool } from './dsh-files.js'
import { object, type HostEvent } from './dsh-host-gateway.js'
import { botRequestId } from './session-history.js'
import { workspaceToolNames } from './read-workspace.js'
import { workspaceEditTool } from './workspace-edit.js'

interface Execution { readonly name: string; readonly agent?: HostAgent }
export interface HostScopedTools {
  get(name: string): unknown
  restrict(filter: { readonly allow: readonly string[] }): () => void
  guard(check: (execution: Execution) => string | undefined): () => void
}

const readonlyTools = ['web_search', 'web_fetch'] as const
interface InstalledAccess {
  owner: HostAccess
  readonly mode: 'attachment' | 'workspace' | 'restricted' | 'operator' | 'native'
}
const installed = new WeakMap<HostAgent, InstalledAccess>()

/** 固定版本 DSH 的作用域限制和最终执行守卫；不依靠模型识别用户角色。 */
export class HostAccess {
  private closed = false
  private readonly dispose: () => void
  private readonly stopTracking: () => unknown
  private readonly nativeTurns = new WeakMap<HostAgent['session'], number>()
  constructor(private readonly host: HostControlContext,
    private readonly store: Pick<BotRepository, 'getTask' | 'pendingTasksForSession' | 'bindingForSession' | 'sessionHistory'>,
    private readonly auth: AuthorizationService, private readonly workspaceIds: readonly string[] = [],
    private readonly workspaceEditing = false, private readonly modeForTask?: (task: TaskRecord) => OwnerPermissionMode) {
    if (!host.tools?.guard) throw new BotError('HOST_ACCESS_UNAVAILABLE', 'DSH 缺少全局工具执行守卫，Bot 未启动。')
    this.dispose = host.tools.guard(execution => {
      const agent = execution.agent
      if (agent && (store.bindingForSession(agent.id) || this.nativeBotTurn(agent))) return this.denial(agent, execution)
    })
    this.stopTracking = host.on('session/event', (session, event) => {
      const id = botRequestId(event as HostEvent)
      const task = id && store.getTask(id)
      if (!task || !task.session.native || task.phase === 'finished' || task.session.sessionId !== object(session).id) return
      const agent = host.agents.get(task.session.sessionId)
      if (!agent) return
      const boundary = host.agents.turnBoundaryOf(agent.session)
      if (boundary.openTurnStartSeq !== null) this.nativeTurns.set(agent.session, boundary.lastTurn)
    })
  }

  prepare(session: BackendSession): void {
    const agent = this.host.agents.get(session.sessionId)
    const tools = (agent?.ctx?.get?.('tools') ?? agent?.ctx?.tools) as HostScopedTools | undefined
    if (!agent || !tools || typeof tools.restrict !== 'function' || typeof tools.guard !== 'function' || typeof tools.get !== 'function') {
      throw new BotError('HOST_ACCESS_UNAVAILABLE', 'DSH 缺少当前版本所需的工具隔离接口，已拒绝提交。')
    }
    const mode = session.native ? 'native' : session.route.attachmentReading ? 'attachment'
      : session.route.workspaceReading ? 'workspace' : session.route.executionMode ?? 'operator'
    const previous = installed.get(agent)
    if (previous) {
      if (previous.mode !== mode) throw new BotError('SESSION_MODE', '不能在同一 DSH 会话内混用不同的工具权限。')
      previous.owner = this
      return
    }
    if (mode === 'attachment') tools.restrict({ allow: [attachmentReadTool] })
    if (mode === 'workspace') tools.restrict({ allow: this.workspaceEditable(session.route) ? [...workspaceToolNames, workspaceEditTool] : workspaceToolNames })
    if (mode === 'restricted') tools.restrict({ allow: readonlyTools.filter(name => tools.get(name) !== undefined) })
    const binding: InstalledAccess = { owner: this, mode }
    installed.set(agent, binding)
    tools.guard(execution => {
      if (binding.mode !== 'native' || binding.owner.nativeBotTurn(agent)) return binding.owner.denial(agent, execution)
    })
  }

  isAttachmentSession(agent: HostAgent): boolean {
    return this.store.bindingForSession(agent.id)?.session.route.attachmentReading === true
      || this.store.pendingTasksForSession(agent.id).some(task => task.ownerFiles && task.inputFiles?.length)
  }

  canUseOwnerFiles(message: ChatMessage): boolean {
    return this.auth.allowed(message, ['owner.files'])
  }

  isWorkspaceSession(agent: HostAgent): boolean {
    return this.workspaceReadable(this.ownerBinding(agent)?.session.route)
  }

  isWorkspaceEditSession(agent: HostAgent): boolean {
    return this.workspaceEditable(this.ownerBinding(agent)?.session.route)
  }

  private ownerBinding(agent: HostAgent) {
    const binding = this.store.bindingForSession(agent.id)
    if (!binding) return
    const owner = binding.ownerId ?? this.store.sessionHistory?.sessionOwner(binding)
    if (owner && this.auth.policy(binding.session.route)?.ownerUserId === owner) return binding
  }

  private workspaceEditable(route?: ConversationRoute): boolean {
    if (!this.workspaceEditing || !route?.workspaceReading || route.attachmentReading || !this.workspaceReadable(route)) return false
    const cap = this.auth.policy(route)?.permissions
    return !cap || ['workspace.edit', 'interaction.answer', 'task.read'].every(permission => cap.includes(permission))
  }

  workspaceEditTask(agent: HostAgent | undefined) {
    const task = this.workspaceTask(agent)
    if (!this.workspaceEditable(task.session.route)) throw new BotError('WORKSPACE_EDIT_DENIED', '当前会话没有私聊工作区修改权限。')
    this.auth.require(task.message, 'workspace.edit')
    return task
  }

  private workspaceReadable(route?: ConversationRoute): boolean {
    if (!route || route.attachmentReading
      || route.chatType !== 'direct' || route.executionMode === 'restricted' || !this.workspaceIds.includes(route.workspaceId)) return false
    const policy = this.auth.policy(route)
    return Boolean(policy && policy.enabled !== false && (!policy.permissions || policy.permissions.includes('workspace.select')))
  }

  workspaceTask(agent: HostAgent | undefined) {
    const task = agent && this.currentTask(agent)
    if (!task || task.cancelRequested || task.session.native || !this.workspaceReadable(task.session.route)) {
      throw new BotError('WORKSPACE_SCOPE', '只能由 Bot 主人在私聊中读取本次任务获准的工作区。')
    }
    this.auth.require(task.message, 'workspace.select')
    return task
  }

  attachment(agent: HostAgent | undefined, fileId: string) {
    const task = agent && this.currentTask(agent)
    const file = task?.inputFiles?.find(value => value.id === fileId)
    if (!task || (!task.session.route.attachmentReading && !task.ownerFiles) || task.cancelRequested || !file) {
      throw new BotError('FILE_ACCESS_DENIED', '只能读取当前任务已获授权的附件。')
    }
    this.auth.require(task.message, 'file.read')
    return { task, file }
  }

  private currentTask(agent: HostAgent) {
    if (this.closed || this.host.agents.get(agent.id) !== agent) {
      throw new BotError('HOST_ACCESS_DENIED', 'Bot 权限检查已关闭，不能继续执行工具。')
    }
    const boundary = this.host.agents.turnBoundaryOf(agent.session)
    const tasks = this.store.pendingTasksForSession(agent.id).filter(task => task.turn === boundary.lastTurn)
    if (boundary.openTurnStartSeq === null || tasks.length !== 1) {
      throw new BotError('HOST_ACCESS_DENIED', '工具调用不属于可验证的 Bot 当前任务。')
    }
    const task = tasks[0]!
    const actor = this.auth.require(task.message, 'chat.submit')
    this.auth.requireResumeAccess(task.message, task.session)
    if (task.ownerFiles) this.auth.require(task.message, 'owner.files')
    if (task.session.route.attachmentMessageId === undefined && (task.session.route.executionMode === 'restricted') === actor.administrator) {
      throw new BotError('HOST_ACCESS_DENIED', '用户身份已变化，请使用新消息进入对应会话。')
    }
    return task
  }

  private nativeBotTurn(agent: HostAgent): boolean {
    const boundary = this.host.agents.turnBoundaryOf(agent.session)
    if (boundary.openTurnStartSeq === null) return false
    if (this.nativeTurns.get(agent.session) === boundary.lastTurn) return true
    // 插件在回合中重载时，仍以该回合的已持久化 Bot 请求为准。
    if (this.closed || !this.store.pendingTasksForSession(agent.id)
      .some(task => task.session.native && task.turn === boundary.lastTurn)) return false
    this.nativeTurns.set(agent.session, boundary.lastTurn)
    return true
  }

  private denial(agent: HostAgent, execution: Execution): string | undefined {
    try {
      const task = this.currentTask(agent)
      if (shouldConfirmTool(execution, task, this.modeForTask)) return '本次操作尚未得到主人确认。'
      if (task.session.route.attachmentReading) {
        return execution.name === attachmentReadTool ? undefined : '附件只读会话不能执行此操作。'
      }
      if (execution.name === workspaceEditTool) {
        this.workspaceEditTask(agent)
        return
      }
      if (workspaceToolNames.includes(execution.name)) {
        this.workspaceTask(agent)
        return
      }
      if (execution.name === attachmentReadTool && !task.ownerFiles) return '只能在附件阅读会话中读取本次附件。'
      if (task.session.route.workspaceReading && !task.session.native) {
        return '此工作区会话只允许使用获准的工作区工具。'
      }
      if (task.session.route.executionMode === 'restricted' && !readonlyTools.includes(execution.name as typeof readonlyTools[number])) {
        return '普通用户仅可问答、阅读授权附件和搜索公开网页，不能执行电脑操作。'
      }
    } catch (error) {
      return error instanceof BotError && error.code === 'HOST_ACCESS_DENIED' ? error.message : '当前用户或任务已无工具执行权限。'
    }
  }

  // 留下拒绝状态，防止卸载时正在运行的任务因移除限制而获得更多能力。
  // 同一 Agent 再次被本插件接管时，prepare 会更新其守卫所有者。
  close(): void { this.closed = true; this.stopTracking(); this.dispose() }
}
