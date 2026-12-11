import { randomBytes } from 'node:crypto'
import type { CommandReply } from '../commands/registry.js'
import type { ChatMessage } from '../contracts.js'
import { BotError } from '../errors.js'
import type { BackendSession, HistoryMessage, HostHistorySession } from '../ports/backend.js'
import type { SessionBinding } from '../ports/repositories.js'
import { botSessionPrefix, routeKey } from '../session-router.js'
import type { ServiceDependencies } from './context.js'
import { assertSessionIdle } from './session.js'

type Scope = NonNullable<CommandReply['historyScope']>
interface DateRange { readonly from: number; readonly until: number }
interface Choice { readonly sessionId: string; readonly range?: DateRange; readonly keyword?: string; readonly seq?: number }
export type HistoryChoices = Map<string, { readonly actor: string; readonly expiresAt: number; readonly items: readonly Choice[] }>
type Target = HostHistorySession & { readonly binding?: SessionBinding }
interface Match { readonly target: Target; readonly title?: string; readonly messages: readonly HistoryMessage[]; readonly time?: number }

const dayMs = 86_400_000
const actorKey = (message: ChatMessage) => JSON.stringify([message.platform, message.botId, message.chatId, message.threadId ?? '', message.senderId])
const normalize = (text: string) => text.toLowerCase().replace(/\s+/gu, ' ').trim()
const includes = (text: string, keyword: string) => normalize(text).includes(keyword)
const clip = (text: string, limit: number) => {
  const characters = Array.from(text)
  return characters.length <= limit ? text : characters.slice(0, limit).join('') + '…'
}

function localDayBoundary(day: string, formatter: Intl.DateTimeFormat): number {
  const midnight = Date.parse(day + 'T00:00:00Z')
  let low = midnight - dayMs * 2
  let high = midnight + dayMs * 2
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (formatter.format(mid) < day) low = mid + 1
    else high = mid
  }
  return low
}

function parseSearch(args: string, formatter: Intl.DateTimeFormat) {
  const [query = '', extract, extra] = args.split(/(?:^|\s+)--extract(?=\s|$)/u).map(value => value.trim())
  if (extra !== undefined || extract === '') throw new BotError('USAGE', '--extract 后须填写要提取的关键词。')
  const date = /^(今天|昨天|\d{4}-\d{2}-\d{2})(?:\s+|$)/u.exec(query)
  if (!date) return { keyword: normalize(query), extract }
  const day = date[1]!
  const today = formatter.format(Date.now())
  const isoDay = (time: number) => new Date(time).toISOString().slice(0, 10)
  const utc = Date.parse((day === '今天' || day === '昨天' ? today : day) + 'T00:00:00Z') - (day === '昨天' ? dayMs : 0)
  if (!Number.isFinite(utc) || (day !== '今天' && day !== '昨天' && isoDay(utc) !== day)) {
    throw new BotError('USAGE', '日期须使用今天、昨天或有效的 YYYY-MM-DD。')
  }
  return {
    keyword: normalize(query.slice(date[0].length)), extract,
    range: { from: localDayBoundary(isoDay(utc), formatter), until: localDayBoundary(isoDay(utc + dayMs), formatter) },
  }
}

export class HistoryService {
  constructor(private readonly options: ServiceDependencies, private readonly choices: HistoryChoices) {}

  private get repository() {
    if (!this.options.store.sessionHistory) throw new BotError('HISTORY_UNAVAILABLE', '当前存储未接入历史会话功能。')
    return this.options.store.sessionHistory
  }

  private get gateway() {
    if (!this.options.gateway.sessionHistory) throw new BotError('HISTORY_UNAVAILABLE', '当前后端未接入 DSH 历史查询。')
    return this.options.gateway.sessionHistory
  }

  private async targets(message: ChatMessage, scope: Scope, signal: AbortSignal): Promise<Target[]> {
    const stored = this.repository.sessionBindings().filter(binding => scope === 'all' || (
      binding.session.route.platform === message.platform && binding.session.route.botId === message.botId
      && this.repository.sessionOwner(binding) === message.senderId))
    const byId = new Map<string, Target>(stored.map(binding => [binding.session.sessionId, {
      sessionId: binding.session.sessionId, workspaceId: binding.session.route.workspaceId, canResume: true, binding,
    }]))
    if (scope === 'all') {
      for (const item of await this.gateway.list(signal)) {
        const original = byId.get(item.sessionId)
        byId.set(item.sessionId, original ? { ...original, workspaceTitle: item.workspaceTitle } : item)
      }
    }
    return [...byId.values()]
  }

  private async inspect(target: Target, signal: AbortSignal, range?: DateRange): Promise<Match> {
    const [title, history] = await Promise.all([
      this.gateway.title(target.sessionId, signal),
      this.gateway.messages(target.sessionId, signal, range?.from),
    ])
    const messages = range ? history.filter(value => value.time >= range.from && value.time < range.until) : history
    return { target, title, messages, time: messages.at(-1)?.time }
  }

  private label(target: Target, title?: string, time?: number): string {
    const when = time === undefined ? '' : ' · ' + new Intl.DateTimeFormat('zh-CN', {
      timeZone: this.options.config.history?.timeZone, dateStyle: 'short', timeStyle: 'short',
    }).format(time)
    const workspace = target.workspaceTitle ?? target.workspaceId ?? '未登记工作区'
    return `${clip(title || '未命名会话', 48)} · ${target.binding ? 'Bot' : 'DSH'} · ${clip(workspace, 45)}${when}\nID ${target.sessionId}`
  }

  private remember(message: ChatMessage, items: readonly Choice[]): string {
    const id = 'H' + randomBytes(5).toString('hex')
    this.choices.set(id, { actor: actorKey(message), expiresAt: Date.now() + 10 * 60_000, items })
    if (this.choices.size > 256) this.choices.delete(this.choices.keys().next().value!)
    return id
  }

  private choice(message: ChatMessage, id: string): Choice {
    const code = /^(H[\da-f]{10})-([1-5])$/u.exec(id)
    if (!code) return { sessionId: id }
    const group = this.choices.get(code[1]!)
    const item = group?.items[Number(code[2]) - 1]
    if (!group || group.actor !== actorKey(message) || group.expiresAt <= Date.now() || !item) {
      throw new BotError('HISTORY_CHOICE', '候选号在当前私聊中不可用，请重新查询或使用完整 ID。')
    }
    return item
  }

  private extract(message: ChatMessage, match: Match, choice: Choice): string {
    const keyword = normalize(choice.keyword ?? '')
    const hits = match.messages.filter(value => value.text.trim()
      && (choice.seq === undefined ? includes(value.text, keyword) : value.seq === choice.seq))
    if (!hits.length) return '在这场会话中没有找到匹配的聊天原文。'
    if (!keyword && choice.seq === undefined) {
      return this.renderMessage(match, hits.at(-1)!, keyword)
    }
    if (hits.length === 1) return this.renderMessage(match, hits[0]!, keyword)
    const recent = hits.slice(-5).reverse()
    const prefix = this.remember(message, recent.map(hit => ({ ...choice, seq: hit.seq })))
    return [this.label(match.target, match.title, match.time), '有多段匹配原文，可用以下命令选择：',
      ...recent.map((hit, index) => `${this.options.commandLink('session.history', 'read ' + prefix + '-' + (index + 1))}  ${clip(hit.text.replace(/\s+/gu, ' '), 95)}`),
    ].join('\n')
  }

  private renderMessage(match: Match, hit: HistoryMessage, keyword: string): string {
    const paragraph = keyword ? hit.text.split(/\n\s*\n/u).find(text => includes(text, keyword)) ?? hit.text : hit.text
    const phrase = keyword.split(' ').map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+')
    const index = Math.max(0, paragraph.search(new RegExp(phrase, 'iu')))
    const before = Array.from(paragraph.slice(0, index)).length
    const start = before > 750 ? before - 180 : 0
    const excerpt = (start ? '…' : '') + clip(Array.from(paragraph).slice(start).join(''), 1000)
    return `${this.label(match.target, match.title, hit.time)}\n${hit.role === 'assistant' ? '助手' : '用户'}原文\n${excerpt}`
  }

  async query(message: ChatMessage, args: string, lifetime: AbortSignal): Promise<CommandReply> {
    const { auth, router, config } = this.options
    const scope = auth.historyScope(message)
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(config.timeoutMs)])
    if (args === 'current') {
      const current = router.currentSession(router.keyFor(message))
      if (!current) return { text: '当前还没有会话，发送下一条普通消息后会创建。', historyScope: scope }
      const metadata = (await this.targets(message, scope, signal)).find(value => value.sessionId === current.sessionId)
      if (!metadata) throw new BotError('HISTORY_MISSING', '当前会话不可查看，请用新会话命令继续。')
      const title = await this.gateway.title(current.sessionId, signal)
      return { text: this.label(metadata, title), historyScope: scope }
    }
    if (/^read(?:\s|$)/u.test(args)) {
      const read = /^read\s+(\S+)(?:\s+([\s\S]+))?$/u.exec(args)
      if (!read) throw new BotError('USAGE', '请填写候选号或完整会话 ID。')
      const choice = this.choice(message, read[1]!)
      const target = (await this.targets(message, scope, signal)).find(value => value.sessionId === choice.sessionId)
      if (!target) throw new BotError('HISTORY_MISSING', '没有可访问的对应会话。')
      const match = await this.inspect(target, signal, choice.range)
      return { text: this.extract(message, match, { ...choice, keyword: read[2] ?? choice.keyword, seq: read[2] ? undefined : choice.seq }), historyScope: scope }
    }

    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: config.history?.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    })
    const search = parseSearch(args, formatter)
    const targets = await this.targets(message, scope, signal)
    const matches: Omit<Match, 'messages'>[] = []
    let singleExtract: Match | undefined
    for (let offset = 0; offset < targets.length; offset += 4) {
      signal.throwIfAborted()
      const batch = await Promise.all(targets.slice(offset, offset + 4).map(async target => {
        try {
          const match = await this.inspect(target, signal, search.range)
          if (search.range && !match.messages.length) return
          if (!search.keyword || includes(match.title ?? '', search.keyword)) return match
          const last = match.messages.filter(value => includes(value.text, search.keyword)).at(-1)
          if (last) return { ...match, time: last.time }
        } catch (error) {
          if (!(error instanceof BotError && error.code === 'SESSION_MISSING')) throw error
        }
      }))
      const found = batch.filter((match): match is Match => !!match)
      if (search.extract && found.length) singleExtract = matches.length + found.length === 1 ? found[0] : undefined
      matches.push(...found.map(({ messages, ...summary }) => summary))
    }
    matches.sort((left, right) => (right.time ?? -1) - (left.time ?? -1))
    if (!matches.length) return { text: '没有找到符合条件的会话。', historyScope: scope }
    if (singleExtract) {
      const text = this.extract(message, singleExtract, {
        sessionId: singleExtract.target.sessionId, keyword: search.extract, range: search.range,
      })
      return { text, historyScope: scope }
    }
    const labels: { readonly sessionId: string; readonly label: string }[] = []
    let budget = 1400
    for (const match of matches.slice(0, 5)) {
      const label = this.label(match.target, match.title, match.time)
      budget -= Array.from(label).length + 20
      if (budget < 0 && labels.length) break
      labels.push({ sessionId: match.target.sessionId, label })
    }
    const items = labels.map(({ sessionId }) => ({ sessionId, keyword: search.extract, range: search.range }))
    const prefix = this.remember(message, items)
    const lines = labels.map(({ label }, index) => `${prefix}-${index + 1}  ${label}`)
    return { text: [...lines, matches.length > items.length ? '可缩小日期范围或增加关键词。' : '',
      '读取：' + this.options.commandLink('session.history', 'read ' + prefix + '-1 [关键词]')].filter(Boolean).join('\n\n'), historyScope: scope }
  }

  async resume(message: ChatMessage, requestId: string, id: string, lifetime: AbortSignal): Promise<CommandReply> {
    const { auth, router, store, config, gateway } = this.options
    auth.require(message, 'session.resume')
    if (!/^\S{1,256}$/u.test(id)) throw new BotError('USAGE', '请填写完整会话 ID。')
    const scope = auth.historyScope(message)
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(config.timeoutMs)])
    const target = (await this.targets(message, scope, signal)).find(value => value.sessionId === id)
    const route = router.routeFor(message)
    const key = routeKey(route)
    const original = target?.binding
    if (!target || (original ? !router.workspaceAllowed(message, original.session.route.workspaceId)
      || original.key !== routeKey(router.routeForWorkspace(message, original.session.route.workspaceId)) || original.session.route.attachmentReading
      || this.repository.sessionOwner(original) !== message.senderId
      : scope !== 'all' || !target.canResume || id.startsWith(botSessionPrefix))) {
      throw new BotError('HISTORY_MISSING', '该会话不在当前私聊可继续的范围内。')
    }
    if (!gateway.resumeSession) throw new BotError('HISTORY_UNAVAILABLE', '当前后端未接入 DSH 会话恢复。')
    const selected: BackendSession = original ? { ...original.session, resumedBy: message.senderId,
      ...(original.key === key ? {} : { resumeKey: key }) }
      : { sessionId: id, route, resumedBy: message.senderId, native: { workspaceId: target.workspaceId } }
    await router.resume(message, requestId, signal, async current => {
      if (store.hasPendingReplies(key) || (current && store.hasPendingReplies(routeKey(current.route)))) {
        throw new BotError('SESSION_BUSY', '当前私聊还有待发回复，请稍后切换。')
      }
      if (current && current.sessionId !== id) await assertSessionIdle(this.options, current, signal, true)
      await assertSessionIdle(this.options, selected, signal)
      auth.requireResumeAccess(message, selected)
      await gateway.resumeSession!(selected, signal)
      auth.requireResumeAccess(message, selected)
      if (router.keyFor(message) !== key) throw new BotError('HISTORY_ACCESS', '当前账号权限已变化，请重新查询。')
      return selected
    })
    return { text: `已切换会话。下一条普通消息将继续此会话。\nID ${id}`, historyScope: scope }
  }
}
