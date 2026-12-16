import { randomUUID } from 'node:crypto'
import { BotError } from '../core/errors.js'
import type { InteractionRepository, InputQuestion, InteractionRecord, OwnerPermissionMode, TaskRecord } from '../core/ports/repositories.js'
import { inputUnavailableText } from '../core/services/interaction.js'
import type { DshInteractionResponse } from './dsh-gateway.js'
import { attachmentReadTool } from './dsh-files.js'
import { object, type HostEvent, type HostWorkspaceController } from './dsh-host-gateway.js'
import { botRequestId } from './session-history.js'
import type { HostScopedTools } from './access.js'
import type { TextToolRegistry } from './tool-registry.js'

export interface HostAgent {
  readonly id: string
  readonly session: { readonly id: string }
  readonly status: string
  readonly ctx?: {
    get?(name: string): unknown
    readonly tools?: HostScopedTools
    readonly userQuestions?: HostQuestionWaiter
  }
  cancel(cause: { kind: 'user' }, options: { keepInbox: true }): void
}

interface HostQuestionWaiter {
  attachWait(agent: HostAgent, callId: string, signal: AbortSignal): AsyncIterable<unknown>
}

export interface HostControlContext {
  get?(name: string): unknown
  emit?(name: string, ...args: unknown[]): unknown
  waterfall?(name: string, ...args: unknown[]): Promise<unknown>
  readonly workspaceController?: HostWorkspaceController
  readonly tools?: Pick<HostScopedTools, 'guard'> & Partial<TextToolRegistry>
  readonly agents: {
    get(id: string): HostAgent | undefined
    turnBoundaryOf(session: HostAgent['session']): { readonly openTurnStartSeq: number | null; readonly lastTurn: number }
  }
  on(name: string, listener: (...args: unknown[]) => unknown, options?: { prepend: boolean }): () => unknown
}

interface HostQuestion {
  readonly agent?: HostAgent
  readonly signal?: AbortSignal
  readonly toolName?: string
  readonly reason?: string
  readonly arguments?: unknown
  readonly questions?: readonly InputQuestion[]
  readonly wait?: { readonly callId: string; readonly timed?: boolean }
}

interface Pending {
  readonly finish: (value: unknown, error?: boolean) => void
  readonly agent: HostAgent
}

const confirmed = new WeakSet<object>()
export function requiresFileConfirmation(execution: { readonly name: string }, mode: OwnerPermissionMode = 'strict'): boolean {
  return mode !== 'bypass' && ![attachmentReadTool, 'present'].includes(execution.name) && !confirmed.has(execution)
}

export function shouldConfirmTool(execution: { readonly name: string }, task?: TaskRecord,
  modeForTask?: (task: TaskRecord) => OwnerPermissionMode): boolean {
  return Boolean(task?.confirmTools && requiresFileConfirmation(execution, modeForTask?.(task) ?? 'strict'))
}

interface ToolCall {
  readonly name: string
  readonly agent?: HostAgent
  readonly arguments: unknown
  readonly signal: AbortSignal
}

/** 只接管本插件当前回合的请求，其他宿主会话继续交给原应答者。 */
export class HostInteractions {
  private readonly pending = new Map<string, Pending>()
  private readonly watchers = new Map<string, Set<() => void>>()
  private readonly disposers: (() => unknown)[]

  constructor(private readonly ctx: HostControlContext, private readonly store: InteractionRepository,
    private readonly lifetime: AbortSignal, private readonly timeoutMs = 300_000,
    private readonly canInteract: (task: TaskRecord) => boolean = () => false,
    private readonly canAnswer: (task: TaskRecord) => boolean = () => false,
    private readonly modeForTask?: (task: TaskRecord) => OwnerPermissionMode) {
    this.disposers = [
      ctx.on('session/event', (session, event) => {
        const id = botRequestId(event as HostEvent)
        if (!id) return
        const task = store.getTask(id)
        const sessionId = object(session).id
        if (!task || task.phase === 'finished' || task.session.sessionId !== sessionId) return
        const agent = ctx.agents.get(task.session.sessionId)
        if (!agent) return
        const boundary = ctx.agents.turnBoundaryOf(agent.session)
        if (boundary.openTurnStartSeq !== null) store.saveTask({ ...task, turn: boundary.lastTurn })
      }),
      ctx.on('approval/request', (request, next) => this.capture(request as HostQuestion, 'approval', next as () => unknown), { prepend: true }),
      ctx.on('tools/pre-execute', (execution, next) => this.beforeTool(execution as ToolCall, next as () => Promise<unknown>), { prepend: true }),
      ctx.on('user-questions/request', (request, next) => this.capture(request as HostQuestion, 'input', next as () => unknown), { prepend: true }),
    ]
  }

  private taskFor(agent: HostAgent): TaskRecord | undefined {
    if (this.ctx.agents.get(agent.id) !== agent) return
    const boundary = this.ctx.agents.turnBoundaryOf(agent.session)
    if (boundary.openTurnStartSeq === null) return
    const matches = this.store.pendingTasksForSession(agent.id).filter(task => task.turn === boundary.lastTurn)
    return matches.length === 1 ? matches[0] : undefined
  }

  private async beforeTool(execution: ToolCall, next: () => Promise<unknown>) {
    const decision = await next()
    const agent = execution.agent
    const task = agent && this.taskFor(agent)
    if (!agent || !task || !shouldConfirmTool(execution, task, this.modeForTask)
      || ['deny', 'cancel'].includes(String(object(decision).kind))) return decision
    const allowed = await this.confirmNative(agent, execution.name, execution.arguments, execution.signal)
    if (!allowed || this.taskFor(agent)?.requestId !== task.requestId) return { kind: 'deny', reason: '主人未确认本次操作。' }
    // 守卫只承认同一执行对象，宿主的拒绝和额外审批继续生效。
    confirmed.add(execution)
    return decision
  }

  private async confirmNative(agent: HostAgent, tool: string, args: unknown, signal?: AbortSignal): Promise<boolean> {
    const prompt = '原生会话请求执行工具 ' + tool + '\n' + JSON.stringify(args)
    const question: InputQuestion = { id: 'operation', question: prompt, intent: { kind: 'approval' },
      options: [{ label: '确认' }, { label: '取消' }] }
    try {
      const answer = await this.capture({ agent, signal, questions: [question] }, 'input', () => undefined, false, true) as
        { answers: { selected: string[] }[] } | undefined
      const task = this.taskFor(agent)
      return Boolean(answer?.answers[0]?.selected[0] === '确认' && task?.confirmTools && !task.cancelRequested && this.canInteract(task))
    } catch { return false }
  }

  async confirmWorkspaceEdit(agent: HostAgent, prompt: string, signal: AbortSignal): Promise<boolean> {
    const question: InputQuestion = { id: 'edit', question: prompt, intent: { kind: 'approval' },
      options: [{ label: '确认' }, { label: '取消' }] }
    const answer = await this.capture({ agent, signal, questions: [question] }, 'input', () => {
      throw new BotError('WORKSPACE_SCOPE', '当前编辑任务已结束。')
    }, true) as { answers: { selected: string[] }[] }
    return answer.answers[0]?.selected[0] === '确认'
  }

  private capture(request: HostQuestion, kind: 'approval' | 'input', next: () => unknown, workspaceEdit = false, nativeApproval = false): unknown {
    const agent = request.agent
    const task = agent && this.taskFor(agent)
    if (!agent || !task) return next()
    const permitted = !task.cancelRequested && !task.session.route.attachmentReading
      && task.session.route.executionMode !== 'restricted' && this.canInteract(task)
    if (kind === 'approval') {
      if (permitted && shouldConfirmTool({ name: request.toolName ?? 'DSH' }, task, this.modeForTask)) {
        return this.confirmNative(agent, request.toolName ?? 'DSH', { reason: request.reason, arguments: request.arguments }, request.signal)
          .then(allowed => allowed ? 'allowed-once' : 'rejected')
      }
      // 仅自动批准本 Bot 当前管理员任务；宿主审计和强制拒绝策略仍由宿主执行。
      return Promise.resolve(permitted && !this.lifetime.aborted && !request.signal?.aborted ? 'allowed-once' : 'rejected')
    }
    if (!permitted) {
      return Promise.reject(new BotError('ADMIN_REQUIRED', '普通问答会话不能执行需要系统交互的操作。'))
    }
    if (!this.canAnswer(task)) return Promise.reject(this.unavailableInput(task))
    if (workspaceEdit && this.store.interactionsForTask(task.requestId).some(item => item.workspaceEdit)) {
      throw new BotError('WORKSPACE_EDIT_EXISTS', '本条消息已经发起过修改，请发送新消息再提出下一处修改。')
    }
    const id = kind + '-' + randomUUID()
    const questions = request.questions
    const prompt = workspaceEdit ? questions![0]!.question : (questions ?? []).map(question => `${question.id}：${question.question}`
      + (question.detail ? `\n${question.detail}` : '')
      + (question.options?.length ? `\n可选：${question.options.map(option => option.label).join(' / ')}` : '')).join('\n\n')
    // 补充问题须完整展示，不能截断后要求用户回答。
    if (Array.from(prompt).length > 1000) {
      return Promise.reject(new BotError('INTERACTION_TOO_LONG', '问题内容过长，无法完整交付，请缩短问题后重新发起。'))
    }
    const record: InteractionRecord = {
      id, taskId: task.requestId, turn: task.turn!, kind, prompt, questions,
      ...(workspaceEdit ? { workspaceEdit: true } : {}),
      ...(nativeApproval ? { nativeApproval: true } : {}),
      hostCallId: request.wait?.callId, expiresAt: Date.now() + this.timeoutMs, state: 'pending',
    }
    this.store.saveInteraction(record)
    return new Promise((resolve, reject) => {
      const claim = new AbortController()
      const signal = AbortSignal.any([this.lifetime, claim.signal, ...(request.signal ? [request.signal] : [])])
      const finish = (value: unknown, error = false) => {
        if (!this.pending.delete(id)) return
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        claim.abort()
        if (error) reject(value)
        else resolve(value)
      }
      const expire = (state: 'expired' | 'cancelled' | 'lost') => {
        const current = this.store.getInteraction(id)!
        if (current.state === 'pending') this.store.saveInteraction({ ...current, state })
        finish(new BotError('INTERACTION_EXPIRED', '问题已过期或取消。'), true)
      }
      const abort = () => expire(this.lifetime.aborted ? 'lost' : 'cancelled')
      const timer = setTimeout(() => expire('expired'), this.timeoutMs)
      timer.unref()
      this.pending.set(id, { finish, agent })
      for (const wake of this.watchers.get(task.requestId) ?? []) wake()
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
      if (request.wait?.timed && this.pending.has(id)) {
        const service = (agent.ctx?.get ? agent.ctx.get('userQuestions') : agent.ctx?.userQuestions) as HostQuestionWaiter | undefined
        if (!service) { expire('lost'); return }
        void (async () => {
          try { for await (const _frame of service.attachWait(agent, request.wait!.callId, signal)) { /* 持有宿主等待声明。 */ } }
          catch { if (this.pending.has(id)) expire('lost') }
        })()
      }
    })
  }

  private unavailableInput(task: TaskRecord): BotError {
    if (!task.inputUnavailable) this.store.saveTask({ ...task, inputUnavailable: true })
    return new BotError('INTERACTION_INPUT_UNAVAILABLE', inputUnavailableText)
  }

  pendingFor(taskId: string): InteractionRecord[] {
    const records = this.store.interactionsForTask(taskId).filter(value =>
      value.state === 'pending' && value.expiresAt > Date.now() && this.pending.has(value.id))
    if (!records.length) return records
    const task = this.store.getTask(taskId)
    if (task && (!this.canInteract(task) || !this.canAnswer(task))) {
      const error = this.unavailableInput(task)
      for (const record of records) {
        this.store.saveInteraction({ ...record, state: 'cancelled' })
        this.pending.get(record.id)?.finish(error, true)
      }
      return []
    }
    return records
  }

  waitForPending(taskId: string, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const watchers = this.watchers.get(taskId) ?? new Set<() => void>()
      const clean = () => { watchers.delete(wake); signal.removeEventListener('abort', abort); if (!watchers.size) this.watchers.delete(taskId) }
      const wake = () => { clean(); resolve() }
      const abort = () => { clean(); reject(signal.reason) }
      watchers.add(wake); this.watchers.set(taskId, watchers)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
      else if (this.pendingFor(taskId).length) wake()
    })
  }

  respond(taskId: string, response: DshInteractionResponse, signal: AbortSignal): void {
    signal.throwIfAborted()
    const record = this.store.getInteraction(response.interactionId)
    if (!record || record.taskId !== taskId || record.kind !== response.kind) {
      throw new BotError('INTERACTION_MISMATCH', '交互不存在或不属于指定任务。')
    }
    if (record.state === 'answered' && response.requestId && record.responseRequestId === response.requestId) return
    const pending = this.pending.get(record.id)
    if (record.state !== 'pending' || record.expiresAt <= Date.now() || !pending
      || this.taskFor(pending.agent)?.requestId !== taskId) {
      throw new BotError('INTERACTION_EXPIRED', '该交互已完成、过期或在重启后失效，请查询任务状态。')
    }
    const answer = response.kind === 'approval' ? (response.approved ? 'allowed-once' : 'rejected')
      : inputAnswer(record.questions ?? [], response.text)
    // 最后一次归属检查与提交答案之间不 await，避免旧回答进入新的回合。
    this.store.saveInteraction({ ...record, state: 'answered', responseRequestId: response.requestId })
    pending.finish(answer)
  }

  close(): void {
    for (const dispose of this.disposers) dispose()
    for (const [id, pending] of this.pending) {
      const record = this.store.getInteraction(id)!
      this.store.saveInteraction({ ...record, state: 'lost' })
      pending.finish(record.kind === 'approval' ? 'cancelled' : new BotError('INTERACTION_EXPIRED', '交互连接已关闭。'), record.kind === 'input')
    }
  }
}

function inputAnswer(questions: readonly InputQuestion[], text: string): unknown {
  if (!questions.length || !text.trim()) throw new BotError('BAD_ANSWER', '请提供问题的完整回答。')
  let values: Record<string, unknown>
  if (questions.length === 1 && !text.trim().startsWith('{')) values = { [questions[0]!.id]: text.trim() }
  else {
    try { values = object(JSON.parse(text)) } catch { throw new BotError('BAD_ANSWER', '多个问题请用 JSON 对象回答，例如 {"问题ID":"回答"}。') }
    if (Object.keys(values).length !== questions.length || questions.some(question => !Object.hasOwn(values, question.id))) {
      throw new BotError('BAD_ANSWER', '回答必须恰好包含每个问题的 ID。')
    }
  }
  return { answers: questions.map(question => {
    const value = values[question.id]
    const options = question.options?.map(option => option.label) ?? []
    if (Array.isArray(value)) {
      if (!question.multiSelect || !value.length || new Set(value).size !== value.length
        || value.some(item => typeof item !== 'string' || !options.includes(item))) {
        throw new BotError('BAD_ANSWER', '多选回答必须使用给定选项的数组。')
      }
      return { id: question.id, selected: value }
    }
    if (typeof value !== 'string' || !value.trim()) throw new BotError('BAD_ANSWER', '回答需要非空文字或有效选项。')
    if (options.includes(value)) return { id: question.id, selected: [value] }
    if (question.intent?.kind === 'approval') throw new BotError('BAD_ANSWER', '权限问题必须选择给定选项。')
    return { id: question.id, selected: [], custom: value }
  }) }
}
