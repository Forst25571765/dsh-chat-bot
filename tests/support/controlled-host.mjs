import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { runBot } from '../../dist/core/bot.js'
import { BotStore } from '../../dist/storage/bot-store.js'
import { SessionRouter } from '../../dist/core/session-router.js'
import { DshHostGateway } from '../../dist/host/dsh-host-gateway.js'
import { HostInteractions } from '../../dist/host/interactions.js'
import { DshConversation, isControlMessage } from '../../dist/handlers/dsh.js'
import { HostAccess } from '../../dist/host/access.js'

export const message = (overrides = {}) => ({
  platform: 'qq', botId: 'app', chatType: 'direct', chatId: 'alice', senderId: 'alice',
  messageId: 'm1', text: '你好', ...overrides,
})
export const address = value => ({ platform: value.platform, botId: value.botId, chatType: value.chatType,
  chatId: value.chatId, messageId: value.messageId, receivedAt: Date.now() })
export function deferred() {
  let resolve
  const promise = new Promise(value => { resolve = value })
  return { promise, resolve }
}
export async function until(condition) {
  for (let index = 0; index < 1000; index++) { if (condition()) return; await delay(1) }
  throw new Error('condition did not become ready')
}

export class ControlledHost {
  sessions = new Map()
  prompts = []
  creates = []
  cancellations = []
  decisions = []
  answers = []
  hooks = new Map()
  waitCalls = 0
  claims = 0
  eventTime = () => Date.now()
  titles = new Map()
  tools = { guard: check => { (this.toolGuards ??= []).push(check); return () => { this.toolGuards = this.toolGuards.filter(value => value !== check) } } }
  onTurn = async () => ({ text: '完成' })
  beforeBoundary
  workspaces = {
    get: id => this.workspaces.list().find(workspace => workspace.id === id),
    list: () => [...new Set(['w1', ...[...this.sessions.values()].map(session => session.workspaceId)])].map(id => ({
      id, title: id, sessionIds: [...this.sessions.values()].filter(session => session.workspaceId === id).map(session => session.id),
    })),
  }
  agents = {
    get: id => this.sessions.get(id)?.agent,
    turnBoundaryOf: session => {
      this.beforeBoundary?.(session)
      return { openTurnStartSeq: session.open, lastTurn: session.turn }
    },
  }
  on(name, callback, options = {}) {
    const hooks = this.hooks.get(name) ?? []
    options.prepend ? hooks.unshift(callback) : hooks.push(callback)
    this.hooks.set(name, hooks)
    return () => { const index = hooks.indexOf(callback); if (index >= 0) hooks.splice(index, 1) }
  }
  get(name) {
    return name === 'sessionQuery' ? { readTitle: async id => this.titles.has(id) ? { title: this.titles.get(id) } : undefined } : undefined
  }
  event(session, type, data) {
    const event = { seq: session.events.length, type, time: this.eventTime(), data }
    session.events.push(event)
    if (type === 'turn/start') { session.open = event.seq; session.turn = data.turn }
    if (type === 'turn/end') session.open = null
    for (const callback of [...this.hooks.get('session/event') ?? []]) callback(session, event)
  }
  async waterfall(name, request) {
    const hooks = [...this.hooks.get(name) ?? []]
    const run = index => hooks[index] ? hooks[index](request, () => run(index + 1)) : Promise.resolve('unavailable')
    return run(0)
  }
  async create(request) {
    this.creates.push(request)
    let id = request.sessionId ?? 'host-' + this.creates.length
    if (this.sessions.get(id)?.turn) id = 'host-' + this.creates.length
    if (!this.sessions.has(id)) {
      const session = { id, workspaceId: request.workspaceId ?? 'w1', turn: 0, open: null, events: [], running: false,
        pendingInput: [], done: Promise.resolve(), accepted: new Set() }
      session.agent = {
        id, session, get status() { return session.running ? 'running' : 'idle' },
        ctx: { tools: {
          get: name => ['web_search', 'web_fetch', 'bash', 'fs_read'].includes(name) ? { name } : undefined,
          restrict: ({ allow }) => { session.allowedTools = allow; return () => {} },
          guard: check => { (session.guards ??= []).push(check); return () => {} },
        }, userQuestions: { attachWait: async function* (_agent, _callId, signal) {
          this.host.claims++
          try { yield { remainingMs: 1000 }; await abortWait(new Promise(() => {}), signal) }
          finally { this.host.claims-- }
        }, host: this } },
        cancel: () => { this.cancellations.push([id, session.turn]); session.abort.abort() },
      }
      this.sessions.set(id, session)
    }
    return { sessionId: id, agentPreset: request.agentPreset ?? 'standard' }
  }
  async list() {
    return { items: [...this.sessions.keys()].map(sessionId => ({ sessionId })) }
  }
  async resolveAgent(id) {
    const agent = this.agents.get(id)
    return agent ? { agent } : { error: { code: 'session/not-found' } }
  }
  async prompt(request) {
    const session = this.sessions.get(request.sessionId)
    if (session.accepted.has(request.requestId)) return { accepted: true }
    session.accepted.add(request.requestId)
    this.prompts.push(request)
    session.running = true
    session.abort = new AbortController()
    const turn = session.turn + 1
    this.event(session, 'turn/start', { turn })
    this.event(session, 'user/message', { role: 'user', source: { kind: 'user', rpcId: request.requestId, principal: request.principal },
      content: request.content })
    session.done = (async () => {
      let result
      try { result = await abortWait(this.onTurn(request, session, session.abort.signal), session.abort.signal) }
      catch { result = { kind: session.abort.signal.aborted ? 'aborted' : 'error' } }
      if (result.text !== undefined) this.event(session, 'assistant/message', {
        turn, message: { role: 'assistant', content: [{ type: 'text', text: result.text }] },
      })
      this.event(session, 'turn/end', { turn, reason: { kind: result.kind ?? 'completed' } })
      session.running = false
    })()
    return { accepted: true }
  }
  async state({ sessionId }, signal) {
    signal.throwIfAborted()
    const session = this.sessions.get(sessionId)
    return { cursor: session.events.length - 1, active: true, running: session.running, queue: [], pendingInput: [] }
  }
  async events({ address: target, throughSeq, beforeSeq }, signal) {
    signal.throwIfAborted()
    return { records: this.sessions.get(target.sessionId).events.filter(value => value.seq <= (throughSeq ?? Infinity)
      && value.seq < (beforeSeq ?? Infinity)).map(event => ({ type: 'event', event })), hasMore: false, cursor: throughSeq }
  }
  async wait(request, signal) {
    this.waitCalls++
    await abortWait(this.sessions.get(request.sessionId).done, signal)
    return { reason: 'idle', state: await this.state(request, signal) }
  }
  async approve(session, signal) {
    const result = await this.waterfall('approval/request', { agent: session.agent, toolName: 'test-tool', reason: '请确认测试操作', signal })
    this.decisions.push(result)
    return result
  }
  async ask(session, signal, questions, timed = false) {
    const result = await this.waterfall('user-questions/request', { agent: session.agent, signal, questions,
      ...(timed ? { wait: { callId: 'host-call', timed: true } } : {}) })
    this.answers.push(result)
    return result
  }
}

function abortWait(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    if (signal.aborted) abort()
  })
}

export function setup(t, overrides = {}, host = new ControlledHost()) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-control-'))
  const path = join(dir, 'state.sqlite')
  const config = { workspaceId: 'w1', groupSessionMode: 'shared', allowedUserIds: ['alice', 'bob'], allowedGroupIds: ['group'],
    ownerUserId: 'alice', adminUserIds: [], timeoutMs: 1000, replyTtlMs: 240000, recoveryIntervalMs: 100, interactionTimeoutMs: 1000, ...overrides }
  let store, bridge, gateway, router, bot, controller, access
  const channels = new Set()
  const logs = []
  const log = { info() {}, warn: value => logs.push(value), error: value => logs.push(value) }
  const wire = () => {
    store = new BotStore(path)
    controller = new AbortController()
    bridge = new HostInteractions(host, store, controller.signal, config.interactionTimeoutMs,
      task => Boolean(bot?.options.auth.allowed(task.message, ['chat.submit']) && bot.options.auth.isAdministrator(task.message)
        && bot.options.auth.canContinue(task.message, task.session)),
      task => bot?.commandAllowed(task.message, 'interaction.input') === true)
    const integration = { host, interactions: bridge }
    gateway = new DshHostGateway(host, host.workspaces, store, integration)
    router = new SessionRouter(config, store, gateway)
    bot = new DshConversation({ botId: 'app', config, router, gateway, store, log })
    access = integration.access = new HostAccess(host, store, bot.options.auth)
  }
  const close = () => { controller.abort(); access.close(); bridge.close(); store.close() }
  wire()
  t.after(async () => { for (const channel of channels) await channel.close(); close(); rmSync(dir, { recursive: true, force: true }) })
  const api = {
    host, config, path, logs,
    get store() { return store }, get bridge() { return bridge }, get gateway() { return gateway },
    get router() { return router }, get bot() { return bot },
    restart() { close(); wire() },
    async open() {
      const local = new AbortController()
      const signal = AbortSignal.any([local.signal, controller.signal])
      const ready = deferred()
      let receive
      const pending = new Set()
      const replies = []
      const running = runBot({ async listen(fn) {
        receive = fn; ready.resolve()
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
        await Promise.allSettled(pending)
      } }, bot.handler, signal, { queueKey: value => router.keyFor(value), bypassQueue: isControlMessage })
      await ready.promise
      const connection = {
        replies,
        publish(value) {
          const task = receive({ message: value, replyAddress: address(value), reply: async text => replies.push({ message: value, text }) })
          pending.add(task)
          void task.finally(() => pending.delete(task)).catch(() => {})
          return task
        },
        async close() { local.abort(); await running; channels.delete(connection) },
      }
      channels.add(connection)
      return connection
    },
    async deliver(values, options = {}) {
      const replies = []
      const channel = { async listen(receive) {
        await Promise.all(values.map(value => receive({ message: value, replyAddress: options.address?.(value) ?? address(value),
          reply: async text => { await options.send?.(value, text); replies.push({ message: value, text }) } })))
      } }
      await runBot(channel, bot.handler, options.signal ?? controller.signal,
        { queueKey: value => router.keyFor(value), bypassQueue: isControlMessage })
      return replies
    },
  }
  return api
}
