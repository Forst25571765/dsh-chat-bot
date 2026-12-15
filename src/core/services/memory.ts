import { createHash } from 'node:crypto'
import { BotError } from '../errors.js'
import type { ChatMessage } from '../contracts.js'
import type { ReferenceFact } from '../ports/backend.js'
import type { MemoryItem } from '../ports/repositories.js'
import type { ServiceDependencies } from './context.js'

export type MemoryTarget = 'personal' | 'chat' | `shared:${string}`

/** 先确定允许的受众空间，再检索；个人记忆不自动进入群聊。 */
export class MemoryService {
  constructor(private readonly options: ServiceDependencies) {}

  private enabled(): void {
    if (this.options.config.memory?.enabled === false) throw new BotError('MEMORY_DISABLED', '当前 Bot 未启用长期记忆。')
  }

  private scope(message: ChatMessage, target: MemoryTarget, write = false, workspaceId = this.options.router.workspaceFor(message)): string {
    const { auth, config } = this.options
    const actor = auth.authorize(message)
    const base = [auth.botId, workspaceId]
    if (target === 'personal') {
      if (message.chatType !== 'direct') throw new BotError('MEMORY_SCOPE', '个人记忆只能在本人的私聊中访问。')
      return JSON.stringify([...base, 'personal', message.platform, message.botId, message.senderId])
    }
    if (target === 'chat') {
      if (message.chatType === 'direct') return this.scope(message, 'personal', write, workspaceId)
      if (write && !actor.administrator) throw new BotError('MEMORY_SCOPE', '群记忆仅允许配置的维护者修改。')
      return JSON.stringify([...base, 'chat', message.platform, message.botId, message.chatId])
    }
    const id = target.slice('shared:'.length)
    const grant = config.memory?.grants?.find(value => value.spaceId === id && value.platform === message.platform
      && value.accountId === message.botId && value.chatType === message.chatType && value.chatId === message.chatId
      && (!value.userIds || value.userIds.includes(message.senderId)) && (write ? value.write : value.read))
    if (!grant) throw new BotError('MEMORY_SCOPE', '当前聊天没有访问该资料空间的权限。')
    return JSON.stringify([...base, 'shared', id])
  }

  private accessible(message: ChatMessage, write: boolean, workspaceId?: string): Map<MemoryTarget, string> {
    const candidates = new Set<MemoryTarget>([message.chatType === 'direct' ? 'personal' : 'chat'])
    for (const grant of this.options.config.memory?.grants ?? []) candidates.add(`shared:${grant.spaceId}`)
    const result = new Map<MemoryTarget, string>()
    for (const target of candidates) {
      try { result.set(target, this.scope(message, target, write, workspaceId)) } catch {}
    }
    return result
  }

  private scopes(message: ChatMessage, write = false, workspaceId?: string): string[] {
    return [...this.accessible(message, write, workspaceId).values()]
  }

  writableTargets(message: ChatMessage): MemoryTarget[] {
    return [...this.accessible(message, true).keys()]
  }

  list(message: ChatMessage): MemoryItem[] {
    this.enabled(); this.options.auth.require(message, 'memory.read')
    return this.options.store.memoriesForScopes(this.scopes(message))
  }

  remember(message: ChatMessage, requestId: string, text: string, target: MemoryTarget = message.chatType === 'direct' ? 'personal' : 'chat'): MemoryItem {
    this.enabled(); this.options.auth.require(message, 'memory.write')
    if (!text.trim() || Buffer.byteLength(text, 'utf8') > 8192) throw new BotError('MEMORY_LENGTH', '记忆内容不能为空，且最多为 8192 字节。')
    const scope = this.scope(message, target, true)
    const id = 'memory-' + createHash('sha256').update(JSON.stringify([scope, requestId])).digest('hex').slice(0, 24)
    return this.options.store.putMemory({ id, scope, text: text.trim(), authorId: message.senderId,
      sourceMessageId: message.messageId, createdAt: Date.now() })
  }

  forget(message: ChatMessage, id: string): void {
    this.enabled(); this.options.auth.require(message, 'memory.delete')
    const item = this.options.store.getMemory(id)
    if (!item || !this.scopes(message, true).includes(item.scope)) throw new BotError('MEMORY_MISSING', '没有找到你有权删除的记忆。')
    this.options.store.deleteMemory(id)
  }

  references(message: ChatMessage, workspaceId?: string): readonly ReferenceFact[] {
    if (this.options.config.memory?.enabled === false || !this.options.auth.allowed(message, ['memory.read'])) return []
    const query = message.text.toLowerCase()
    const terms = [...new Set(query.match(/[\p{L}\p{N}]+/gu) ?? [])]
    const items = this.options.store.memoriesForScopes(this.scopes(message, false, workspaceId))
      .map(item => ({ item, score: terms.reduce((score, term) => score + (item.text.toLowerCase().includes(term) ? 2 : 0),
      JSON.parse(item.scope)[2] === 'shared' ? 0 : 1) }))
      .filter(value => value.score > 0).sort((a, b) => b.score - a.score || b.item.createdAt - a.item.createdAt)
    let remaining = this.options.config.memory?.maxReferenceBytes ?? 4096
    const limit = this.options.config.memory?.maxItems ?? 5
    const result: ReferenceFact[] = []
    for (const { item } of items) {
      const bytes = Buffer.byteLength(JSON.stringify({ id: item.id, spaceId: item.scope, text: item.text }), 'utf8')
      if (bytes > remaining) continue
      result.push({ id: item.id, spaceId: item.scope, text: item.text })
      remaining -= bytes
      if (result.length >= limit) break
    }
    return result
  }
}
