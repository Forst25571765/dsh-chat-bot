import test from 'node:test'
import assert from 'node:assert/strict'
import { AuthorizationService } from '../dist/core/authorization.js'
import { createCommandRegistry } from '../dist/commands/index.js'
import { readCoreBotConfig } from '../dist/runtime/config.js'
import { requestIdFor } from '../dist/core/session-router.js'
import { setupBot, until } from './support/bot-runtime.mjs'
import { setup, message, address, deferred } from './support/controlled-host.mjs'

const user = (overrides = {}) => ({ senderId: 'bob', chatId: 'bob', ...overrides })
const policies = () => [['qq', 'qq-app'], ['weixin', 'wx-app']].map(([platform, accountId]) => ({ platform, accountId,
  ownerUserId: 'alice', publicChat: true, allowedUserIds: [], allowedGroupIds: ['group'], adminUserIds: [] }))
const signal = new AbortController().signal

test('命令访问配置校验角色与稳定 ID，默认开放帮助、新建和本人任务命令，停用优先于开放', () => {
  const config = readCoreBotConfig({ CHAT_BOT_WORKSPACE_ID: 'w1', CHAT_BOT_COMMANDS: '{"access":{"help":"user"}}' })
  assert.equal(config.commands.access.help, 'user')
  for (const access of [null, [], 'user', { help: 'public' }, { '': 'user' }]) {
    assert.throws(() => readCoreBotConfig({ CHAT_BOT_WORKSPACE_ID: 'w1', CHAT_BOT_COMMANDS: JSON.stringify({ access }) }), /access/)
  }
  const registry = createCommandRegistry()
  const publicCommands = ['help', 'session.new', 'task.status', 'task.stop', 'task.result']
  const userEntryPoints = [...publicCommands, 'session.history', 'session.resume']
  for (const command of registry.list()) assert.equal(command.access, userEntryPoints.includes(command.id) ? 'user' : 'admin')
  const authorization = new AuthorizationService('test', policies)
  const ordinary = message({ botId: 'qq-app', ...user() })
  for (const id of userEntryPoints) assert.equal(authorization.commandAllowed(ordinary, registry.get(id)), publicCommands.includes(id))
  assert.throws(() => createCommandRegistry({ access: { typo: 'user' } }), /已注册/)
  assert.throws(() => registry.register({ id: 'bad', name: 'bad', description: 'bad', access: 'public', execution: 'control', execute() {} }))
  assert.equal(createCommandRegistry({ access: { help: 'user' }, disabled: ['help'] }).get('help'), undefined)
})

test('默认帮助和三个任务命令仅在原账号、原聊天向提交者开放本人任务', async t => {
  const context = await setupBot(t, { policies: policies() })
  context.host.onTurn = async () => ({ text: '本人任务完成' })
  for (const channel of [context.qq, context.weixin]) {
    const other = channel === context.qq ? context.weixin : context.qq
    await channel.publish(user({ text: '提问', messageId: 'own' }))
    const id = context.host.prompts.at(-1).requestId.slice(-12)
    for (const [name, expected] of [['status', /已完成/], ['stop', /已完成/], ['result', /本人任务完成/]]) {
      const command = user({ messageId: name + '-own', text: '/' + name + ' ' + id })
      await channel.publish(command)
      assert.match(channel.sent.at(-1).text, expected)
      for (const [target, scope] of [[channel, { senderId: 'eve', chatId: 'eve' }], [other, {}]]) {
        await target.publish({ ...command, ...scope, messageId: name + '-foreign-' + channel.identity.platform })
        assert.match(target.sent.at(-1).text, /没有找到/)
      }
    }
  }
  assert.equal(context.host.prompts.length, 2)
  assert.equal(context.host.cancellations.length, 0)
})

test('公开帮助与查询使用同一策略，重命名和别名不改变权限，QQ 与微信均生效', async t => {
  const context = await setupBot(t, { policies: policies(), config: { commands: {
    access: { 'task.result': 'admin', 'task.stop': 'admin' }, names: { help: 'usage', 'task.status': 'state' }, aliases: { help: ['h'], 'task.status': ['s'] },
  } } })
  await context.qq.publish(user({ text: '\\h', messageId: 'help' }))
  assert.match(context.qq.sent.at(-1).text, /\/usage/)
  assert.match(context.qq.sent.at(-1).text, /\/new/)
  assert.match(context.qq.sent.at(-1).text, /\/state/)
  assert.doesNotMatch(context.qq.sent.at(-1).text, /\/(stop|result|remember|memory|input|history|resume)\b/)
  await context.weixin.publish(user({ text: '/usage', messageId: 'wx-help' }))
  assert.match(context.weixin.sent.at(-1).text, /\/state/)
  await context.qq.publish(user({ text: '普通聊天', messageId: 'chat' }))
  const session = context.host.sessions.get(context.host.prompts.at(-1).sessionId)
  assert.deepEqual(session.allowedTools, ['web_search', 'web_fetch'])
  await context.qq.publish(user({ text: '/s', messageId: 'status' }))
  assert.match(context.qq.sent.at(-1).text, /已完成/)
  assert.doesNotMatch(context.qq.sent.at(-1).text, /\/result/)
  await context.qq.publish(user({ text: '/stop', messageId: 'closed-stop' }))
  assert.match(context.qq.sent.at(-1).text, /管理员/)
  assert.equal(context.host.prompts.length, 1)
  assert.equal(context.bot.auth.allowed({ ...user(), platform: 'qq', botId: 'qq-app', chatType: 'direct', messageId: 'outside' }, ['help.read']), false)
})

test('new 也可通过统一策略收紧，不再保留绕过配置的特殊入口', async t => {
  const context = await setupBot(t, { policies: policies(), config: { commands: { access: { help: 'user', 'session.new': 'admin' } } } })
  await context.qq.publish(user({ text: '\\new', messageId: 'closed-new' }))
  assert.match(context.qq.sent.at(-1).text, /管理员/)
  await context.qq.publish(user({ text: '/help', messageId: 'help' }))
  assert.doesNotMatch(context.qq.sent.at(-1).text, /\/new\b/)
  await context.qq.publish({ text: '/new', messageId: 'owner-new' })
  assert.match(context.qq.sent.at(-1).text, /已切换/)
})

test('开放停止命令只允许停止本人任务，不提升角色或泄漏业务能力', async t => {
  const context = await setupBot(t, { policies: policies() })
  await context.qq.publish({ messageId: 'owner-task' })
  const ownerId = context.host.prompts.at(-1).requestId
  const finish = deferred(); t.after(() => finish.resolve())
  context.host.onTurn = async () => { await finish.promise; return { text: '完成' } }
  const running = context.qq.publish(user({ messageId: 'running' }))
  await until(() => context.host.prompts.length === 2)
  await context.qq.publish(user({ text: '/stop ' + ownerId, messageId: 'foreign-stop' }))
  assert.match(context.qq.sent.at(-1).text, /没有找到/)
  assert.equal(context.host.cancellations.length, 0)
  await context.qq.publish(user({ text: '\\stop', messageId: 'own-stop' }))
  await running
  assert.ok(context.qq.sent.some(item => /已请求停止/.test(item.text)))
  assert.equal(context.host.cancellations.length, 1)
  const source = { platform: 'qq', botId: 'qq-app', chatType: 'direct', messageId: 'outside', ...user() }
  assert.equal(context.bot.auth.modeFor(source), 'restricted')
  assert.throws(() => context.bot.application.services.tasks.lookupForStop(source), /管理员/)
})

test('公开记忆写入后可写本人私聊，群空间仍由管理员维护', async t => {
  const context = await setupBot(t, { policies: policies(), config: { commands: { access: { 'memory.remember': 'user', 'memory.list': 'user' } } } })
  await context.qq.publish(user({ text: '/remember 我的偏好', messageId: 'remember' }))
  assert.match(context.qq.sent.at(-1).text, /已保存/)
  await context.qq.publish(user({ text: '/memory', messageId: 'list' }))
  assert.match(context.qq.sent.at(-1).text, /我的偏好/)
  await context.qq.publish(user({ chatType: 'group', chatId: 'group', text: '/remember 群设置', messageId: 'group-write' }))
  assert.match(context.qq.sent.at(-1).text, /群记忆仅允许/)
  await context.qq.publish(user({ text: '/forget memory-id', messageId: 'closed-forget' }))
  assert.match(context.qq.sent.at(-1).text, /管理员/)
})

test('扩展命令可声明 user，配置可收紧；未声明的业务能力仍被拒绝', async t => {
  let calls = 0
  const context = await setupBot(t, { policies: policies(), config: { commands: { access: { 'test.locked': 'admin' } } }, commands: [
    { id: 'test.public', name: 'ping', access: 'user', permissions: ['help.read'], description: '公开扩展', execution: 'control', execute() { calls++; return 'PONG' } },
    { id: 'test.locked', name: 'locked', access: 'user', description: '配置收紧', execution: 'control', execute() { calls++; return 'locked' } },
    { id: 'test.undeclared', name: 'undeclared', access: 'user', description: '未声明写入', execution: 'control', execute(context) {
      context.services.memory.remember(context.message, context.requestId, '不应写入')
      return 'unexpected'
    } },
  ] })
  await context.qq.publish(user({ text: '/ping', messageId: 'ping' }))
  assert.equal(context.qq.sent.at(-1).text, 'PONG')
  await context.qq.publish(user({ text: '/locked', messageId: 'locked' }))
  assert.match(context.qq.sent.at(-1).text, /管理员/)
  await context.qq.publish(user({ text: '/undeclared', messageId: 'undeclared' }))
  assert.match(context.qq.sent.at(-1).text, /管理员/)
  assert.equal(calls, 1)
})

test('渠道 permissions 继续作为上限，公开命令不会绕过它', async t => {
  const configured = policies(); configured[0].permissions = ['chat.submit', 'session.reset', 'task.read']
  const context = await setupBot(t, { policies: configured, config: { commands: { access: { help: 'user' } } } })
  await context.qq.publish(user({ text: '/help', messageId: 'denied-help' }))
  assert.match(context.qq.sent.at(-1).text, /没有执行该操作的权限/)
  assert.equal(context.store.getCommand(requestIdFor({ platform: 'qq', botId: 'qq-app', chatType: 'direct', ...user(), messageId: 'denied-help' })), undefined)
})

test('补充回答命令停用或渠道缺少权限时，立即拒绝补充请求', async t => {
  for (const disabled of [true, false]) {
    await t.test(disabled ? '命令停用' : '渠道缺少权限', async t => {
      const configured = policies()
      if (!disabled) configured[0].permissions = ['chat.submit', 'task.read']
      const context = await setupBot(t, { policies: configured, config: {
        commands: { disabled: disabled ? ['interaction.input'] : [] }, interactionTimeoutMs: 30_000,
      } })
      context.host.onTurn = async (_request, session, signal) => ({ text: JSON.stringify(await context.host.ask(session, signal,
        [{ id: 'detail', question: '请补充内容' }], true)) })
      await context.qq.publish({ messageId: 'input-unavailable' })
      const taskId = context.host.prompts[0].requestId
      assert.deepEqual(context.store.interactionsForTask(taskId), [])
      assert.equal(context.store.getTask(taskId).outcome.state, 'failed')
      assert.equal(context.host.claims, 0)
      const text = context.qq.sent.at(-1).text
      assert.match(text, /当前聊天无法提交补充回答/)
      assert.doesNotMatch(text, /\/input|等待回答/)
    })
  }
})

test('待发补充问题重新检查渠道权限，收紧后结束等待', async t => {
  const configured = policies()
  configured[0].permissions = ['chat.submit', 'task.read', 'interaction.answer']
  const context = await setupBot(t, { policies: configured, config: { commandPrefixes: ['!'],
    commands: { names: { 'interaction.input': 'answer' } }, recoveryIntervalMs: 60_000, interactionTimeoutMs: 30_000 } })
  context.host.onTurn = async (_request, session, signal) => ({ text: JSON.stringify(await context.host.ask(session, signal,
    [{ id: 'detail', question: '请补充内容' }], true)) })
  context.bot.channels.disconnected('qq', 'qq-app')
  await context.qq.publish({ messageId: 'pending-question' })
  const taskId = context.host.prompts[0].requestId
  const [interaction] = context.store.interactionsForTask(taskId)
  const outboxId = `${taskId}:interaction:${interaction.id}`
  const item = context.store.getOutbox(outboxId)
  assert.equal(item.state, 'ready')
  assert.ok(item.text.includes(`!answer ${interaction.id}`))
  assert.equal(context.host.claims, 1)
  assert.deepEqual(context.qq.sent, [])

  configured[0].permissions = ['chat.submit', 'task.read']
  const packet = context.bot.application.delivery.packet(item)
  assert.equal(await packet.sending(signal), false)
  assert.equal(context.store.getOutbox(outboxId).state, 'blocked')
  context.bot.channels.ready('qq', 'qq-app')
  await context.bot.application.recoverOnce(context.bot.channels, signal)
  await context.host.sessions.values().next().value.done
  await context.bot.application.recoverOnce(context.bot.channels, signal)
  assert.equal(context.store.getInteraction(interaction.id).state, 'cancelled')
  assert.equal(context.host.claims, 0)
  assert.match(context.qq.sent.at(-1).text, /当前聊天无法提交补充回答/)
  assert.ok(context.qq.sent.every(item => !item.text.includes('!answer')))
})

test('授权视图绑定原消息，重查当前身份且不污染普通会话的权限', () => {
  const configured = policies()
  const auth = new AuthorizationService('bot', () => configured)
  const source = { platform: 'qq', botId: 'qq-app', chatType: 'direct', ...user(), messageId: 'command', text: '' }
  const scoped = auth.forCommand(source, { id: 'memory.remember', access: 'user', permissions: ['memory.write'] })
  assert.doesNotThrow(() => scoped.require(source, 'memory.write'))
  assert.throws(() => auth.require(source, 'memory.write'), /管理员/)
  assert.throws(() => scoped.require({ ...source, messageId: 'other' }, 'memory.write'), /本次请求/)
  assert.throws(() => scoped.require(source, 'file.delete'), /管理员/)
  assert.equal(scoped.modeFor(source), 'restricted')
  const owner = { ...source, ...user({ senderId: 'alice', chatId: 'alice' }) }
  const operator = auth.forCommand(owner, { id: 'admin-only', permissions: ['memory.write'] })
  configured[0].ownerUserId = 'new-owner'
  assert.throws(() => operator.require(owner, 'memory.write'), /管理员/)
})

test('重启后恢复公开命令回执会重新检查当前策略，收紧或停用后不发送', async t => {
  for (const next of [{ access: { help: 'user' } }, { access: { help: 'admin' } }, { disabled: ['help'] }]) {
    const context = setup(t, { commands: { access: { help: 'user' } } })
    const input = message(user({ text: '/help', messageId: 'pending-help' }))
    const packet = await context.bot.handler(input, signal, { replyAddress: address(input) })
    assert.match(packet.text, /\/new/)
    context.config.commands = next; context.restart()
    const sent = []
    await context.bot.recoverOnce({ async listen() {}, restore: () => async text => sent.push(text) }, signal)
    const state = context.store.getOutbox(requestIdFor(input)).state
    const allowed = next.access?.help === 'user'
    assert.equal(sent.length, allowed ? 1 : 0)
    assert.equal(state, allowed ? 'sent' : 'blocked')
  }
})

test('公开文件命令仅在本次发送中获得声明的 file.send 能力', async t => {
  const input = { platform: 'qq', botId: 'qq-app', chatType: 'direct', ...user(), text: '/export', messageId: 'export' }
  const body = Buffer.from('owned-report')
  const stored = { id: 'report', name: 'report.txt', mediaType: 'text/plain', sizeBytes: body.length, createdAt: Date.now(),
    scope: { botId: 'test-bot', workspaceId: 'w1', platform: 'qq', accountId: 'qq-app', chatType: 'direct', chatId: 'bob', threadId: '', ownerId: 'bob' },
    origin: { kind: 'generated', requestId: requestIdFor(input) } }
  const fileStore = { async get(id) { return id === stored.id ? stored : undefined }, async put() { throw new Error('unused') },
    async open() { return (async function* () { yield body })() }, async delete() {} }
  const context = await setupBot(t, { policies: policies(), fileStore, commands: [{ id: 'test.export', name: 'export', access: 'user',
    permissions: ['file.send'], description: '本人报告', execution: 'control', execute: () => ({ text: '报告', files: [{ id: stored.id }] }) }] })
  const sent = []
  context.qq.sendFiles = async (_address, files, stop) => {
    for (const file of files) for await (const chunk of await file.open(stop)) sent.push(Buffer.from(chunk).toString())
  }
  await context.qq.publish(input)
  assert.deepEqual(sent, ['owned-report'])
  assert.equal(context.bot.auth.allowed(input, ['file.send']), false)
  assert.equal(context.store.getOutbox(requestIdFor(input)).state, 'sent')
})
