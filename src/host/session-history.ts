import { BotError } from '../core/errors.js'
import type { HistoryMessage, SessionHistoryGateway } from '../core/ports/backend.js'
import type { BackendRepository } from '../core/ports/repositories.js'
import { object, type HostEvent, type HostSessionController, type HostWorkspaceRegistry } from './dsh-host-gateway.js'

export interface HostTitleReader {
  readTitle(sessionId: string, signal: AbortSignal): Promise<{ readonly title: string } | undefined>
}

export function botRequestId(event: HostEvent): string | undefined {
  if (event.type !== 'user/message') return
  const source = object(object(event.data).source)
  // DSH 界面请求带宿主验证的 principal。Bot 通过同进程控制器提交，不带远端身份。
  if (source.principal === undefined && typeof source.rpcId === 'string') return source.rpcId
}

export function historyError(error: unknown): unknown {
  const code = object(error).code
  if (code === 'session/not-found' || code === 'subagent/not-found') return new BotError('SESSION_MISSING', 'DSH 会话已不存在或不可用。')
  if (code === 'session/writer-held') return new BotError('SESSION_BUSY', '该会话正由另一个 DSH 进程使用，请在原端结束该会话后重试。')
  return error
}

export class DshSessionHistory implements SessionHistoryGateway {
  constructor(private readonly controller: HostSessionController, private readonly workspaces: HostWorkspaceRegistry,
    private readonly store: Pick<BackendRepository, 'getTask'>, private readonly titles?: HostTitleReader) {}

  async list(signal: AbortSignal) {
    const result = await this.controller.list?.({}, signal)
    const workspaces = new Map<string, { id: string; title?: string }>()
    for (const workspace of this.workspaces.list?.() ?? []) {
      for (const id of workspace.sessionIds) if (!workspaces.has(id)) workspaces.set(id, workspace)
    }
    return (result?.items ?? []).map(item => {
      const workspace = workspaces.get(item.sessionId)
      return { sessionId: item.sessionId, workspaceId: workspace?.id, workspaceTitle: workspace?.title,
        canResume: item.origin !== 'subagent' && !(this.workspaces.archivedSessionIds?.includes(item.sessionId)) }
    })
  }

  async title(sessionId: string, signal: AbortSignal): Promise<string | undefined> {
    try { return (await this.titles?.readTitle(sessionId, signal))?.title }
    catch (error) { throw historyError(error) }
  }

  private visibleText(sessionId: string, event: HostEvent): Omit<HistoryMessage, 'seq' | 'time'> | undefined {
    const data = object(event.data)
    if (event.type === 'user/message') {
      const source = object(data.source)
      if (source.kind !== undefined && source.kind !== 'user') return
      const id = botRequestId(event)
      const task = id && this.store.getTask(id)
      // Bot 的持久消息不包含交给模型的记忆参考或文件桥提示。
      const text = task && task.session.sessionId === sessionId ? task.inputText ?? task.message.text : textParts(data.content)
      return { role: 'user', text }
    }
    if (event.type === 'assistant/message' && !data.interrupted) {
      const text = textParts(object(data.message).content)
      if (text.trim()) return { role: 'assistant', text }
    }
  }

  async messages(sessionId: string, signal: AbortSignal, from?: number): Promise<HistoryMessage[]> {
    const visible: HistoryMessage[] = []
    let beforeSeq: number | undefined
    do {
      signal.throwIfAborted()
      const page = await this.controller.events({ address: { kind: 'session', sessionId }, beforeSeq, maxMessages: 100 }, signal)
        .catch(error => { throw historyError(error) })
      for (const { event } of page.records) {
        if (event.time === undefined || !Number.isFinite(event.time) || (from !== undefined && event.time < from)) continue
        const message = this.visibleText(sessionId, event)
        if (message) visible.push({ ...message, seq: event.seq, time: event.time })
      }
      if (!page.hasMore) break
      const oldest = page.records[0]?.event.seq
      if (oldest === undefined || (beforeSeq !== undefined && oldest >= beforeSeq)) {
        throw new BotError('HISTORY_STALLED', 'DSH 历史读取没有推进，请稍后再查。')
      }
      beforeSeq = oldest
    } while (true)
    return visible.sort((left, right) => left.seq - right.seq)
  }
}

function textParts(content: unknown): string {
  return Array.isArray(content) ? content.flatMap(value => {
    const block = object(value)
    return block.type === 'text' && typeof block.text === 'string' ? [block.text] : []
  }).join('\n') : ''
}
