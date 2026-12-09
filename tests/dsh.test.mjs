import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { EventEmitter } from 'node:events'
import { runBot } from '../dist/core/bot.js'
import { QqAdapter } from '../dist/channels/qq/index.js'
import { routeFor, routeKey, requestIdFor, SessionRouter } from '../dist/core/session-router.js'
import { BotStore } from '../dist/storage/bot-store.js'
import { DshHostGateway } from '../dist/host/dsh-host-gateway.js'
import { readDshBotConfig } from '../dist/host/config.js'
import { createDshHandler } from '../dist/handlers/dsh.js'

const message = (overrides = {}) => ({
  platform: 'qq', botId: 'app', chatType: 'direct', chatId: 'alice', senderId: 'alice',
  messageId: 'm1', text: '你好', ...overrides,
})
const config = (overrides = {}) => ({
  workspaceId: 'w1', groupSessionMode: 'shared', allowedUserIds: ['alice', 'bob'],
  ownerUserId: 'alice', adminUserIds: ['bob'],
  allowedGroupIds: ['group'], dataDir: '/unused', timeoutMs: 5000, ...overrides,
})
function deferred() {
  let resolve
  const promise = new Promise(value => { resolve = value })
  return { promise, resolve }
}

// 采用 0.2.2-rc.5 的 prompt ack、rpcId、turn 与分页事件格式，不模拟虚构的 runTask API。
class Host {
  sessions = new Map()
  prompts = []
  creates = []
  accepted = new Set()
  onTurn = async () => ({ text: '来自 DSH 的答案' })
  failCreate = false
  throwAfterAdmission = false
  pageSize = Infinity
  workspaces = { get: id => ['w1', 'w2'].includes(id) ? {
    sessionIds: [...this.sessions].filter(([, value]) => value.workspaceId === id).map(([key]) => key),
  } : undefined }

  async create(request) {
    this.creates.push(request)
    if (this.failCreate) throw new Error('private provider detail')
    let sessionId = request.sessionId
    if (!sessionId || this.sessions.get(sessionId)?.turn) sessionId = 'generated-' + this.creates.length
    if (!this.sessions.has(sessionId)) this.sessions.set(sessionId, {
      workspaceId: request.workspaceId, events: [], turn: 0, running: false, pendingInput: [], done: Promise.resolve(),
    })
    return { sessionId, agentPreset: request.agentPreset ?? 'standard' }
  }

  event(session, type, data) { session.events.push({ seq: session.events.length, type, data }) }

  async prompt(request) {
    if (this.accepted.has(request.requestId)) return { accepted: true }
    this.accepted.add(request.requestId)
    this.prompts.push(request)
    const session = this.sessions.get(request.sessionId)
    session.running = true
    const turn = ++session.turn
    this.event(session, 'agent/inbox/spliced', {
      target: 'next-turn', inserted: [{ role: 'user', content: request.content, source: { kind: 'user', rpcId: request.requestId } }],
    })
    this.event(session, 'turn/start', { turn })
    this.event(session, 'user/message', { role: 'user', content: request.content, source: { kind: 'user', rpcId: request.requestId } })
    session.done = (async () => {
      let outcome
      try { outcome = await this.onTurn(request, session, turn) } catch { outcome = { kind: 'error' } }
      session.pendingInput = []
      if (outcome.text !== undefined) this.event(session, 'assistant/message', {
        turn, step: 0, message: { role: 'assistant', content: [
          { type: 'reasoning', text: 'private reasoning' }, { type: 'text', text: outcome.text },
          { type: 'tool-call', name: 'private-tool' },
        ] },
      })
      this.event(session, 'turn/end', { turn, reason: { kind: outcome.kind ?? 'completed', error: { message: 'secret upstream error' } } })
      if (outcome.foreign) {
        session.turn = turn + 1
        this.event(session, 'turn/start', { turn: turn + 1 })
        this.event(session, 'user/message', { source: { kind: 'user', rpcId: 'foreign' } })
        this.event(session, 'assistant/message', {
          turn: turn + 1, message: { content: [{ type: 'text', text: '不属于本条 QQ 消息' }] },
        })
        this.event(session, 'turn/end', { turn: turn + 1, reason: { kind: 'completed' } })
      }
      session.running = false
    })()
    if (this.throwAfterAdmission) throw new Error('connection lost after commit')
    return { accepted: true }
  }

  async state({ sessionId }, signal) {
    signal.throwIfAborted()
    const session = this.sessions.get(sessionId)
    return {
      cursor: session.events.length - 1, active: true, running: session.running,
      queue: [], pendingInput: [...session.pendingInput],
    }
  }

  async wait({ sessionId }, signal) {
    const session = this.sessions.get(sessionId)
    if (session.pendingInput.length) return { reason: 'input-required', state: await this.state({ sessionId }, signal) }
    await new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      session.done.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
      if (signal.aborted) abort()
    })
    return { reason: 'idle', state: await this.state({ sessionId }, signal) }
  }

  async events({ address, throughSeq, beforeSeq }, signal) {
    signal.throwIfAborted()
    const all = this.sessions.get(address.sessionId).events.filter(event =>
      event.seq <= (throughSeq ?? Infinity) && event.seq < (beforeSeq ?? Infinity))
    const selected = all.slice(-this.pageSize)
    return { records: selected.map(event => ({ type: 'event', event })), hasMore: selected.length < all.length, cursor: throughSeq }
  }
}

function setup(t, overrides = {}, host = new Host()) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-chat-test-'))
  const path = join(dir, 'state.sqlite')
  let store = new BotStore(path)
  const settings = config(overrides)
  const errors = []
  const log = { info() {}, warn() {}, error: value => errors.push(value) }
  let gateway, router, handler
  const wire = () => {
    gateway = new DshHostGateway(host, host.workspaces, store)
    router = new SessionRouter(settings, store, gateway)
    handler = createDshHandler({ botId: 'app', config: settings, router, gateway, store, log })
  }
  wire()
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  return {
    host, settings, path, errors,
    get store() { return store }, get gateway() { return gateway }, get router() { return router }, get handler() { return handler },
    restart() { store.close(); store = new BotStore(path); wire() },
  }
}

async function deliver(context, messages, reply = async () => {}) {
  const replies = []
  const channel = { async listen(receive) {
    await Promise.all(messages.map(value => receive({
      message: value, reply: async text => { await reply(value, text); replies.push({ message: value, text }) },
    })))
  } }
  await runBot(channel, context.handler, new AbortController().signal, { queueKey: value => context.router.keyFor(value) })
  return replies
}

test('配置明确选择群策略、白名单与宿主数据目录，无授权时拒绝启动', () => {
  const env = { CHAT_BOT_WORKSPACE_ID: 'w1', QQ_ALLOWED_USER_IDS: ' alice, bob\nalice ', DSH_HOME: join(tmpdir(), 'isolated-dsh') }
  const result = readDshBotConfig(env)
  assert.deepEqual(result.allowedUserIds, ['alice', 'bob'])
  assert.equal(result.groupSessionMode, 'shared')
  assert.equal(result.dataDir, join(env.DSH_HOME, 'plugins', 'dsh-chat-bot'))
  assert.equal(readDshBotConfig({ ...env, QQ_GROUP_SESSION_MODE: 'per-user' }).groupSessionMode, 'per-user')
  for (const change of [
    { CHAT_BOT_WORKSPACE_ID: '' }, { QQ_ALLOWED_USER_IDS: '' }, { QQ_ALLOWED_USER_IDS: '*' },
    { QQ_ALLOWED_GROUP_IDS: '*' }, { QQ_GROUP_SESSION_MODE: 'typo' }, { CHAT_BOT_TIMEOUT_MS: 'NaN' },
    { CHAT_BOT_TIMEOUT_MS: '0' }, { CHAT_BOT_DATA_DIR: 'relative/path' },
  ]) assert.throws(() => readDshBotConfig({ ...env, ...change }))
})

test('新配置名称兼容宿主环境文件，旧进程环境配置仍可读取且新名称优先', () => {
  const modern = {
    CHAT_BOT_WORKSPACE_ID: 'w1', CHAT_BOT_PRESET_ID: 'minimal',
    CHAT_BOT_TIMEOUT_MS: '5000', CHAT_BOT_INTERACTION_TIMEOUT_MS: '6000',
    CHAT_BOT_RECOVERY_INTERVAL_MS: '250', CHAT_BOT_DATA_DIR: join(tmpdir(), 'bot-aliases'),
    QQ_ALLOWED_USER_IDS: 'alice',
  }
  const legacy = Object.fromEntries(Object.entries(modern).map(([key, value]) => [key.replace(/^CHAT_BOT_/, 'DSH_BOT_'), value]))
  assert.deepEqual(readDshBotConfig(legacy), readDshBotConfig(modern))
  assert.equal(readDshBotConfig({ ...legacy, CHAT_BOT_WORKSPACE_ID: 'w2' }).workspaceId, 'w2')
  assert.throws(() => readDshBotConfig({ ...legacy, CHAT_BOT_WORKSPACE_ID: '' }))
})

test('共享群按群绑定，按成员策略隔离，私聊不随群策略改变', () => {
  const shared = config()
  const members = config({ groupSessionMode: 'per-user' })
  const group = message({ chatType: 'group', chatId: 'group' })
  const key = (value, policy) => routeKey(routeFor(value, policy))
  assert.equal(key(group, shared), key({ ...group, senderId: 'bob' }, shared))
  assert.notEqual(key(group, members), key({ ...group, senderId: 'bob' }, members))
  assert.notEqual(key(group, shared), key(group, members))
  assert.equal(key(message(), shared), key(message(), members))
  for (const change of [{ botId: 'other' }, { chatType: 'direct' }, { chatId: 'other' }, { threadId: 't1' }]) {
    assert.notEqual(key(group, shared), key({ ...group, ...change }, shared))
  }
  assert.notEqual(key(group, shared), key(group, { ...shared, workspaceId: 'w2' }))
  assert.equal(key(group, shared), key({ ...group, threadId: '' }, shared))
})

test('并发首条消息只创建一次，重启复用原 Session 与实际 Preset', async t => {
  const context = setup(t)
  const signal = new AbortController().signal
  const sessions = await Promise.all(Array.from({ length: 8 }, () => context.router.getOrCreate(message(), signal)))
  assert.equal(new Set(sessions.map(value => value.sessionId)).size, 1)
  assert.equal(context.host.creates.length, 1)
  assert.equal(sessions[0].presetId, 'standard')
  context.restart()
  const reused = await context.router.getOrCreate(message({ messageId: 'm2' }), signal)
  assert.equal(reused.sessionId, sessions[0].sessionId)
  assert.equal(context.host.creates.length, 1)
})

test('创建失败的意图保留，重启后使用相同 ID 重试；实例锁防止同时监听', async t => {
  const context = setup(t)
  assert.throws(() => new BotStore(context.path), error => error.code === 'STORE_BUSY')
  context.host.failCreate = true
  await assert.rejects(context.router.getOrCreate(message(), new AbortController().signal))
  const candidate = context.host.creates[0].sessionId
  context.restart()
  context.host.failCreate = false
  const session = await context.router.getOrCreate(message(), new AbortController().signal)
  assert.equal(session.sessionId, candidate)
})

test('未授权用户、群或 Bot 在创建会话和提交前被拒绝；预留控制命令不当作模型任务', async t => {
  const context = setup(t)
  for (const value of [
    message({ senderId: 'mallory' }), message({ botId: 'other-app' }),
    message({ chatType: 'group', chatId: 'unauthorized-group' }),
    message({ text: '/stop' }), message({ text: '/new' }),
  ]) {
    const replies = await deliver(context, [value])
    assert.equal(replies.length, 1)
  }
  assert.equal(context.host.creates.length, 0)
  assert.equal(context.host.prompts.length, 0)
})

test('多轮复用历史、跨聊天隔离；回复只包含本回合可见文字，排除工具和推理', async t => {
  const context = setup(t)
  context.host.onTurn = async (_request, _session, turn) => ({ text: `第 ${turn} 轮回答`, foreign: turn === 1 })
  context.host.pageSize = 2
  const first = await deliver(context, [message()])
  assert.equal(first[0].text, '第 1 轮回答')
  const second = await deliver(context, [message({ messageId: 'm2', text: '接着说' })])
  assert.equal(second[0].text, '第 3 轮回答')
  await deliver(context, [message({ chatId: 'bob', senderId: 'bob' })])
  assert.equal(context.host.creates.length, 2)
  assert.equal(context.host.prompts[0].sessionId, context.host.prompts[1].sessionId)
  assert.notEqual(context.host.prompts[1].sessionId, context.host.prompts[2].sessionId)
  const record = context.store.getTask(requestIdFor(message()))
  assert.equal(record.turn, 1)
  assert.equal(record.reply.state, 'sent')
})

test('群共享复用同一会话，按成员隔离使用不同会话并保留发言者身份', async t => {
  for (const mode of ['shared', 'per-user']) {
    const context = setup(t, { groupSessionMode: mode })
    await deliver(context, [
      message({ chatType: 'group', chatId: 'group' }),
      message({ chatType: 'group', chatId: 'group', senderId: 'bob', messageId: 'm2' }),
    ])
    assert.equal(context.host.creates.length, mode === 'shared' ? 1 : 2)
    assert.match(context.host.prompts[0].content[0].text, /alice/)
  }
})

test('同会话的队列覆盖发送阶段，不同会话可以并发推进', async t => {
  const context = setup(t)
  const sending = deferred()
  const release = deferred()
  const running = deliver(context, [message(), message({ messageId: 'm2' })], async value => {
    if (value.messageId === 'm1') { sending.resolve(); await release.promise }
  })
  await sending.promise
  assert.equal(context.host.prompts.length, 1)
  const other = await deliver(context, [message({ chatId: 'bob', senderId: 'bob', messageId: 'b1' })])
  assert.equal(other.length, 1)
  release.resolve()
  await running
  assert.equal(context.host.prompts.length, 3)
})

test('同一事件并发和重启后重投均只执行一次；已发送的结果不会再发', async t => {
  const context = setup(t)
  const value = message()
  assert.equal((await deliver(context, [value, value])).length, 1)
  context.restart()
  assert.equal((await deliver(context, [value])).length, 0)
  assert.equal(context.host.prompts.length, 1)
  assert.equal(context.host.creates.length, 1)
})

test('群策略切换保留各自绑定，重投仍指向原请求；切回后复用原共享会话', async t => {
  const context = setup(t)
  const group = message({ chatType: 'group', chatId: 'group' })
  await deliver(context, [group])
  const sharedSession = context.host.prompts[0].sessionId
  context.settings.groupSessionMode = 'per-user'
  context.restart()
  assert.equal((await deliver(context, [group])).length, 0)
  assert.equal(context.host.creates.length, 1)
  await deliver(context, [{ ...group, messageId: 'm2' }])
  assert.notEqual(context.host.prompts[1].sessionId, sharedSession)
  context.settings.groupSessionMode = 'shared'
  context.restart()
  await deliver(context, [{ ...group, messageId: 'm3' }])
  assert.equal(context.host.prompts[2].sessionId, sharedSession)
  assert.equal(context.host.creates.length, 2)
})

test('任务已受理但还没回复时退出，重启查询原回合，不重复 prompt', async t => {
  const context = setup(t)
  const value = message()
  const signal = new AbortController().signal
  const session = await context.router.getOrCreate(value, signal)
  await context.gateway.submitTask({ session, message: value, requestId: requestIdFor(value) }, signal)
  await context.host.sessions.get(session.sessionId).done
  context.restart()
  const replies = await deliver(context, [value])
  assert.equal(replies[0].text, '来自 DSH 的答案')
  assert.equal(context.host.prompts.length, 1)
})

test('QQ 发送失败保留未知状态，重启重投不重跑任务也不盲目重复发送', async t => {
  const context = setup(t)
  await assert.rejects(deliver(context, [message()], async () => { throw new Error('send timeout') }))
  assert.equal(context.store.getTask(requestIdFor(message())).reply.state, 'unknown')
  context.restart()
  assert.equal((await deliver(context, [message()])).length, 0)
  assert.equal(context.host.prompts.length, 1)
})

test('宿主在受理后报错，保留待核实状态；后续消息先核对旧任务，避免重复执行', async t => {
  const context = setup(t)
  context.host.throwAfterAdmission = true
  const replies = await deliver(context, [message()])
  assert.match(replies[0].text, /待核实/)
  assert.equal(context.store.getTask(requestIdFor(message())).phase, 'uncertain')
  await context.host.sessions.values().next().value.done
  context.host.throwAfterAdmission = false
  const next = await deliver(context, [message({ messageId: 'm2' })])
  assert.equal(next[0].text, '来自 DSH 的答案')
  assert.equal(context.host.prompts.length, 2)
  assert.equal(context.store.getTask(requestIdFor(message())).phase, 'finished')
})

test('等待超时明确反馈并保留运行任务，后续消息不会进入仍忙碌的 Session', async t => {
  const context = setup(t, { timeoutMs: 20 })
  const latch = deferred()
  context.host.onTurn = async () => { await latch.promise; return { text: '迟到的答案' } }
  const timer = setInterval(() => {}, 1000)
  t.after(() => { clearInterval(timer); latch.resolve() })
  const replies = await deliver(context, [message()])
  assert.match(replies[0].text, /超时/)
  assert.equal(context.host.sessions.values().next().value.running, true)
  const blocked = await deliver(context, [message({ messageId: 'm2' })])
  assert.match(blocked[0].text, /仍有任务/)
  assert.equal(context.host.prompts.length, 1)
  latch.resolve()
  await context.host.sessions.values().next().value.done
})

test('未接入桥接的宿主交互引导到 DSH，旧审批命令不会被当成回答或新回合', async t => {
  const context = setup(t)
  const latch = deferred()
  context.host.onTurn = async (_request, session) => {
    session.pendingInput = ['approval']
    await latch.promise
    return { text: '已在 DSH 处理审批' }
  }
  t.after(() => latch.resolve())
  assert.match((await deliver(context, [message()]))[0].text, /DSH 界面处理/)
  assert.match((await deliver(context, [message({ messageId: 'm2', text: '同意' })]))[0].text, /仍有任务/)
  assert.match((await deliver(context, [message({ messageId: 'm3', text: '/approve' })]))[0].text, /未注册或已停用/)
  assert.equal(context.host.prompts.length, 1)
  latch.resolve()
  await context.host.sessions.values().next().value.done
})

test('错误、取消和空结果分别反馈，原始供应商错误不进入 QQ', async t => {
  for (const outcome of [{ kind: 'error' }, { kind: 'aborted' }, { text: '' }, { kind: 'max-tokens' }]) {
    const context = setup(t)
    context.host.onTurn = async () => outcome
    const replies = await deliver(context, [message()])
    assert.equal(replies.length, 1)
    assert.doesNotMatch(replies[0].text, /secret|private/)
    assert.notEqual(context.store.getTask(requestIdFor(message())).outcome.state, 'completed')
  }
})

test('非法工作区和跨聊天绑定在宿主提交前拒绝', async t => {
  const context = setup(t)
  const signal = new AbortController().signal
  const session = await context.router.getOrCreate(message(), signal)
  await assert.rejects(context.gateway.submitTask({
    session, message: message({ chatId: 'bob' }), requestId: 'bad',
  }, signal), error => error.code === 'ROUTE_MISMATCH')
  await assert.rejects(context.gateway.submitTask({
    session: { ...session, route: { ...session.route, chatId: 'bob' } },
    message: message({ chatId: 'bob' }), requestId: 'forged',
  }, signal), error => error.code === 'ROUTE_MISMATCH')
  await assert.rejects(context.gateway.createSession({ route: { ...session.route, workspaceId: 'missing' } }, signal),
    error => error.code === 'WORKSPACE_MISSING')
  assert.equal(context.host.prompts.length, 0)
})

test('长回复按 Unicode 字符限制，完整输出留在宿主任务记录中', async t => {
  const context = setup(t)
  context.host.onTurn = async () => ({ text: '🙂'.repeat(3000) })
  const replies = await deliver(context, [message()])
  assert.ok(Array.from(replies[0].text).length < 200)
  assert.match(replies[0].text, /^节选\n🙂[\s\S]*DSH 原会话/)
  assert.doesNotMatch(replies[0].text, /展开|下一页/)
  assert.equal(context.store.getTask(requestIdFor(message())).outcome.text, '🙂'.repeat(3000))
})

test('QQ 适配器到真实网关处理器再回原聊天的装配闭环', async t => {
  const context = setup(t)
  const control = new AbortController()
  class Qq extends EventEmitter {
    sent = []
    async start(signal) { await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })) }
    async sendText(target, text) { this.sent.push({ target, text }) }
  }
  const qq = new Qq()
  const running = runBot(new QqAdapter('app', qq, { info() {}, warn() {}, error() {} }), context.handler, control.signal,
    { queueKey: value => context.router.keyFor(value) })
  try {
    const target = { scope: 'c2c', targetId: 'alice', msgId: 'original' }
    await Promise.all(qq.listeners('message').map(listener => listener({}, {
      kind: 'c2c', rawEventType: 'C2C_MESSAGE_CREATE', content: '请调用 DSH',
      senderId: 'alice', messageId: 'original', replyTarget: target,
    })))
    assert.deepEqual(qq.sent, [{ target, text: '来自 DSH 的答案' }])
  } finally { control.abort(); await running }
})

test('卸载取消等待和待排队消息，已受理的宿主回合继续运行且不发送迟到回复', async t => {
  const context = setup(t)
  const latch = deferred()
  context.host.onTurn = async () => { await latch.promise; return { text: '迟到' } }
  const control = new AbortController()
  const replies = []
  const channel = { async listen(receive) {
    const pending = [message(), message({ messageId: 'm2' })].map(value => receive({ message: value, reply: async text => replies.push(text) }))
    await tick()
    control.abort()
    await Promise.all(pending)
  } }
  await runBot(channel, context.handler, control.signal, { queueKey: value => context.router.keyFor(value) })
  assert.deepEqual(replies, [])
  assert.equal(context.host.prompts.length, 1)
  assert.equal(context.host.sessions.values().next().value.running, true)
  latch.resolve()
  await context.host.sessions.values().next().value.done
})
