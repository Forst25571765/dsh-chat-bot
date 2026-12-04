import { BotError } from '../core/errors.js'
import type { AuthorizationService } from '../core/authorization.js'
import type { BackendSession } from '../core/ports/backend.js'
import type { BotRepository } from '../core/ports/repositories.js'
import type { HostAgent, HostControlContext } from './interactions.js'

interface Execution { readonly name: string; readonly agent?: HostAgent }
export interface HostScopedTools {
  get(name: string): unknown
  restrict(filter: { readonly allow: readonly string[] }): () => void
  guard(check: (execution: Execution) => string | undefined): () => void
}

const readonlyTools = ['web_search', 'web_fetch'] as const
const installed = new WeakMap<HostAgent, { owner: HostAccess; restricted: boolean }>()

/** 固定版本 DSH 的作用域限制和最终执行守卫；不依靠模型识别用户角色。 */
export class HostAccess {
  private closed = false
  private readonly dispose: () => void
  constructor(private readonly host: HostControlContext, private readonly store: Pick<BotRepository, 'pendingTasksForSession' | 'bindingForSession'>,
    private readonly auth: AuthorizationService) {
    if (!host.tools?.guard) throw new BotError('HOST_ACCESS_UNAVAILABLE', 'DSH 缺少全局工具执行守卫，Bot 未启动。')
    this.dispose = host.tools.guard(execution => {
      if (!execution.agent || !store.bindingForSession(execution.agent.id)) return
      return this.denial(execution.agent, execution)
    })
  }

  prepare(session: BackendSession): void {
    const agent = this.host.agents.get(session.sessionId)
    const tools = (agent?.ctx?.get?.('tools') ?? agent?.ctx?.tools) as HostScopedTools | undefined
    if (!agent || !tools || typeof tools.restrict !== 'function' || typeof tools.guard !== 'function' || typeof tools.get !== 'function') {
      throw new BotError('HOST_ACCESS_UNAVAILABLE', 'DSH 缺少当前版本所需的工具隔离接口，已拒绝提交。')
    }
    const restricted = session.route.executionMode === 'restricted'
    const previous = installed.get(agent)
    if (previous) {
      if (previous.restricted !== restricted) throw new BotError('SESSION_MODE', '不能在同一 DSH 会话内混用受限和操作模式。')
      previous.owner = this
      return
    }
    if (restricted) tools.restrict({ allow: readonlyTools.filter(name => tools.get(name) !== undefined) })
    const binding = { owner: this, restricted }
    installed.set(agent, binding)
    tools.guard(execution => binding.owner.denial(agent, execution))
  }

  private denial(agent: HostAgent, execution: Execution): string | undefined {
    try {
      if (this.closed || this.host.agents.get(agent.id) !== agent) return 'Bot 权限检查已关闭，不能继续执行工具。'
      const boundary = this.host.agents.turnBoundaryOf(agent.session)
      const tasks = this.store.pendingTasksForSession(agent.id).filter(task => task.turn === boundary.lastTurn)
      if (boundary.openTurnStartSeq === null || tasks.length !== 1) return '工具调用不属于可验证的 Bot 当前任务。'
      const task = tasks[0]!
      const actor = this.auth.require(task.message, 'chat.submit')
      const restricted = task.session.route.executionMode === 'restricted'
      if (restricted === actor.administrator) return '用户身份已变化，请使用新消息进入对应会话。'
      if (restricted && !readonlyTools.includes(execution.name as typeof readonlyTools[number])) {
        return '普通用户仅可问答、阅读授权附件和搜索公开网页，不能执行电脑操作。'
      }
    } catch { return '当前用户或任务已无工具执行权限。' }
  }

  // 留下拒绝状态，防止卸载时正在运行的任务因移除限制而获得更多能力。
  // 同一 Agent 再次被本插件接管时，prepare 会更新其守卫所有者。
  close(): void { this.closed = true; this.dispose() }
}
