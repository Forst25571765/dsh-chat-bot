import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { CommandRegistry } from '../dist/core/commands/registry.js'
import { AuthorizationService } from '../dist/core/authorization.js'
import { readDeployment } from '../dist/runtime/config.js'
import { setupBot, until } from './support/bot-runtime.mjs'
import { requestIdFor } from '../dist/core/session-router.js'
import { deferred } from './support/controlled-host.mjs'

test('核心依赖保持在核心目录，公开导出不触发平台 SDK 装配', async () => {
  const walk = path => readdirSync(path, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? walk(join(path, entry.name)) : [join(path, entry.name)])
  for (const path of walk('src/core').filter(path => path.endsWith('.ts'))) {
    const source = readFileSync(path, 'utf8')
    assert.doesNotMatch(source, /from\s+['"][^'"]*(?:channels\/|host\/|storage\/|@tencent|node:sqlite)/, path)
    assert.doesNotMatch(source, /process\.env/, path)
  }
  const api = await import('dsh-chat-bot/core')
  assert.equal(typeof api.BotRuntime, 'function')
  assert.equal(typeof api.AuthorizationService, 'function')
  assert.equal(typeof api.CommandRegistry, 'function')
  assert.equal(typeof api.runBot, 'function')
})

test('授权按渠道账号隔离，同名身份不继承权限，注册来源无法伪造', () => {
  const policies = [{ platform: 'qq', accountId: 'q', allowedUserIds: ['alice'], allowedGroupIds: ['g'] },
    { platform: 'weixin', accountId: 'w', allowedUserIds: ['bob'], allowedGroupIds: [] }]
  const auth = new AuthorizationService('core', () => policies)
  const message = { platform: 'qq', botId: 'q', chatType: 'direct', chatId: 'alice', senderId: 'alice', messageId: '1', text: 'hello' }
  assert.equal(auth.authorize(message).principal.botId, 'core')
  assert.throws(() => auth.authorize({ ...message, platform: 'weixin', botId: 'w' }))
  assert.equal(auth.authorize({ ...message, platform: 'weixin', botId: 'w', senderId: 'bob' }).principal.accountId, 'w')
  assert.throws(() => auth.authorize({ ...message, platform: 'weixin', botId: 'w', senderId: 'bob' }, { platform: 'qq', accountId: 'q' }))
  assert.throws(() => auth.authorize({ ...message, chatType: 'group', chatId: 'other' }))
  policies[0].enabled = false
  assert.throws(() => auth.authorize(message))
})

test('仅启用微信时无需 QQ 凭据，配置仍保持默认拒绝和严格校验', () => {
  const env = { CHAT_BOT_WORKSPACE_ID: 'w1', WEIXIN_BOT_ID: 'wx', WEIXIN_BOT_BASE_URL: 'https://example.invalid',
    WEIXIN_BOT_TOKEN_REF: 'WX_TOKEN', WEIXIN_ALLOWED_USER_IDS: 'alice' }
  const deployment = readDeployment(env)
  assert.equal(deployment.channels[0].platform, 'weixin')
  assert.equal(deployment.config.id, 'default')
  assert.equal(readDeployment({ ...env, WEIXIN_REPLY_TTL_MS: '3600000' }).channels[0].replyTtlMs, 3_600_000)
  assert.throws(() => readDeployment({ ...env, WEIXIN_ALLOWED_USER_IDS: '' }))
  assert.throws(() => readDeployment({ ...env, CHAT_BOT_CHANNELS: 'null' }))
  assert.throws(() => readDeployment({ ...env, CHAT_BOT_CHANNELS: '[{"platform":"weixin","accountId":"w","allowedUserIds":["*"],"allowedGroupIds":[]}]' }))
  assert.equal(readDeployment({ CHAT_BOT_CHANNELS: '[]' }), undefined)
})

test('注册表统一别名、前缀、帮助，拒绝冲突并在运行后冻结', () => {
  const registry = new CommandRegistry(['/', '\\'])
  registry.register({ id: 'test.ping', name: 'ping', aliases: ['pong'], description: '测试', permissions: ['test.read'], execution: 'control', execute: () => 'OK' })
  assert.equal(registry.parse('\\pong value').command.id, 'test.ping')
  assert.equal(registry.parse('//ping').text, '/ping')
  assert.equal(registry.help(() => false), '')
  assert.match(registry.help(), /ping.*测试/)
  assert.throws(() => registry.register({ id: 'other', name: 'pong', description: 'duplicate', execution: 'control', execute() {} }))
  registry.seal()
  assert.throws(() => registry.register({ id: 'new', name: 'new', description: 'new', execution: 'control', execute() {} }))
})

test('QQ、微信共用核心，但相同 ID 的事件、会话和回复保持隔离', async t => {
  const context = await setupBot(t)
  await Promise.all([context.qq.publish(), context.weixin.publish()])
  assert.equal(context.host.prompts.length, 2)
  assert.notEqual(context.host.prompts[0].sessionId, context.host.prompts[1].sessionId)
  assert.equal(context.qq.sent.length, 1)
  assert.equal(context.weixin.sent.length, 1)
  await context.qq.publish()
  assert.equal(context.host.prompts.length, 2)
  await assert.rejects(context.qq.publish({ platform: 'weixin', botId: 'wx-app', messageId: 'spoof' }))
  const db = new DatabaseSync(join(context.directory, 'state.sqlite'), { readOnly: true })
  const identity = db.prepare('SELECT data FROM bot_identity').get().data
  assert.doesNotMatch(identity, /never-serialize|adapter|allowedUserIds/)
  db.close()
})

test('只挂微信适配器可以执行任务及命令，新增命令不进入模型', async t => {
  let calls = 0
  const context = await setupBot(t, { onlyWeixin: true, config: { commandPrefixes: ['\\', '/'] }, commands: [
    { id: 'test.ping', name: 'ping', aliases: ['pong'], description: '测试扩展', permissions: ['help.read'], execution: 'control', execute: () => { calls++; return 'PONG' } },
  ] })
  await context.weixin.publish({ text: '\\pong', messageId: 'cmd' })
  await context.weixin.publish({ text: '\\pong', messageId: 'cmd' })
  assert.equal(calls, 1)
  assert.equal(context.host.prompts.length, 0)
  await context.weixin.publish({ text: '/not_registered', messageId: 'unknown' })
  assert.match(context.weixin.sent.at(-1).text, /未注册/)
  assert.equal(context.host.prompts.length, 0)
  await context.weixin.publish({ text: '/help', messageId: 'help' })
  assert.match(context.weixin.sent.at(-1).text, /ping/)
  await context.weixin.publish({ text: 'normal', messageId: 'normal' })
  assert.equal(context.host.prompts.length, 1)
  assert.equal(context.qq.receive, undefined)
})

test('共享核心及时接收状态命令，撤销授权后不发送模型结果', async t => {
  const context = await setupBot(t)
  const result = deferred()
  context.host.onTurn = () => result.promise
  const work = context.qq.publish({ messageId: 'work' })
  await until(() => context.host.prompts.length === 1)
  await context.qq.publish({ text: '/status', messageId: 'status' })
  assert.match(context.qq.sent.at(-1).text, /运行中/)
  context.policies[0].allowedUserIds = []
  result.resolve({ text: 'should not be delivered' })
  await work
  assert.equal(context.qq.sent.some(item => item.text === 'should not be delivered'), false)
  assert.equal(context.store.outboxWithState('blocked').length, 1)
  await context.bot.application.recoverOnce(context.bot.channels, context.controller.signal)
  assert.equal(context.qq.sent.some(item => item.text === 'should not be delivered'), false)
})

test('显式记忆跨新会话保留，私聊记忆不进入群或同名微信用户，删除后停止检索', async t => {
  const context = await setupBot(t)
  await context.qq.publish({ text: '/remember 回复默认简短', messageId: 'remember' })
  const memory = context.store.memoriesForScopes([JSON.stringify(['test-bot', 'w1', 'personal', 'qq', 'qq-app', 'alice'])])[0]
  assert.ok(memory)
  await context.qq.publish({ text: '/new', messageId: 'new' })
  await context.qq.publish({ text: '你好', messageId: 'chat' })
  assert.match(JSON.stringify(context.host.prompts.at(-1).content), /回复默认简短/)
  assert.equal(context.host.prompts.at(-1).content.at(-1).text, '你好')
  await context.weixin.publish({ text: '你好', messageId: 'wx-chat' })
  assert.doesNotMatch(JSON.stringify(context.host.prompts.at(-1).content), /回复默认简短/)
  await context.qq.publish({ chatType: 'group', chatId: 'group', text: '你好', messageId: 'group-chat' })
  assert.doesNotMatch(JSON.stringify(context.host.prompts.at(-1).content), /回复默认简短/)
  await context.qq.publish({ text: '/forget ' + memory.id, messageId: 'forget' })
  await context.qq.publish({ text: '/new', messageId: 'new-after-forget' })
  await context.qq.publish({ text: '你好', messageId: 'after-forget' })
  assert.doesNotMatch(JSON.stringify(context.host.prompts.at(-1).content), /回复默认简短/)
})

test('共享资料须逐聊天授权，个人和群记忆写入权限不能通过目标参数绕过', async t => {
  const context = await setupBot(t, { config: { memory: { grants: [
    { spaceId: 'docs', platform: 'qq', accountId: 'qq-app', chatType: 'direct', chatId: 'alice', read: true, write: true },
    { spaceId: 'docs', platform: 'weixin', accountId: 'wx-app', chatType: 'direct', chatId: 'alice', read: true },
  ] } } })
  await context.qq.publish({ text: '/remember shared:docs 发布前运行 check', messageId: 'shared' })
  await context.weixin.publish({ text: 'check', messageId: 'allowed' })
  assert.match(JSON.stringify(context.host.prompts.at(-1).content), /发布前运行 check/)
  await context.weixin.publish({ text: '/remember shared:docs 修改', messageId: 'denied-write' })
  assert.match(context.weixin.sent.at(-1).text, /没有访问/)
  await context.qq.publish({ chatType: 'group', chatId: 'group', senderId: 'bob', text: '/remember 内容', messageId: 'group-write' })
  assert.match(context.qq.sent.at(-1).text, /维护者/)
  await context.weixin.publish({ chatId: 'bob', senderId: 'bob', text: 'check', messageId: 'not-granted' })
  assert.doesNotMatch(JSON.stringify(context.host.prompts.at(-1).content), /发布前运行 check/)
})

test('相同用户不能从微信停止 QQ 任务，QQ 本人的停止及时生效', async t => {
  const context = await setupBot(t)
  context.host.onTurn = () => new Promise(() => {})
  const work = context.qq.publish({ messageId: 'running' })
  await until(() => context.host.prompts.length === 1)
  const id = context.host.prompts[0].requestId
  await context.weixin.publish({ messageId: 'foreign-stop', text: '/stop ' + id })
  assert.match(context.weixin.sent.at(-1).text, /没有找到/)
  assert.equal(context.host.cancellations.length, 0)
  await context.qq.publish({ messageId: 'own-stop', text: '/stop ' + id })
  await work
  assert.equal(context.host.cancellations.length, 1)
  assert.ok(context.qq.sent.some(item => /已请求停止/.test(item.text)))
})

test('平台就绪重复通知不会启动多个恢复循环，离线渠道一批记录不阻挡在线渠道', async t => {
  const context = await setupBot(t)
  const first = context.bot.application.startRecovery(context.bot.channels, context.controller.signal)
  context.qq.notify(); context.weixin.notify(); context.qq.notify()
  assert.equal(context.bot.application.startRecovery(context.bot.channels, context.controller.signal), first)
  context.bot.channels.disconnected('qq', 'qq-app')
  const message = { platform: 'qq', botId: 'qq-app', chatType: 'direct', chatId: 'alice', senderId: 'alice', messageId: 'offline', text: 'hello' }
  for (let index = 0; index < 120; index++) context.store.enqueueOutbox({ id: 'offline-' + index,
    routeKey: context.bot.router.keyFor(message), message, kind: 'notice', text: 'offline', state: 'ready',
    address: { platform: 'qq', botId: 'qq-app', chatType: 'direct', chatId: 'alice', messageId: 'offline-' + index, receivedAt: Date.now() } })
  const online = { ...message, platform: 'weixin', botId: 'wx-app', messageId: 'online' }
  context.store.enqueueOutbox({ id: 'online-result', routeKey: context.bot.router.keyFor(online), message: online,
    kind: 'notice', text: 'online recovery', state: 'ready', address: { ...online, receivedAt: Date.now() } })
  await context.bot.application.recoverOnce(context.bot.channels, context.controller.signal)
  assert.equal(context.qq.sent.length, 0)
  assert.equal(context.weixin.sent.filter(item => item.text === 'online recovery').length, 1)
})

test('命令别名改变后历史分类保持不变，转义文本作为原始事件的同一任务处理', async t => {
  const context = await setupBot(t, { config: { commands: { names: { 'session.new': 'reset' }, aliases: { 'session.new': ['fresh'] } } } })
  await context.qq.publish({ messageId: 'unknown-old-name', text: '/new' })
  assert.match(context.qq.sent.at(-1).text, /未注册/)
  await context.qq.publish({ messageId: 'new-name', text: '/fresh' })
  assert.match(context.qq.sent.at(-1).text, /已切换/)
  await context.qq.publish({ messageId: 'escaped', text: '//reset' })
  assert.equal(context.host.prompts.at(-1).content.at(-1).text, '/reset')
  const event = context.store.getEvent(requestIdFor({ platform: 'qq', botId: 'qq-app', chatType: 'direct', chatId: 'alice', messageId: 'escaped' }))
  assert.equal(event.kind, 'task')
  assert.equal(event.message.text, '//reset')
  await context.qq.publish({ messageId: 'escaped', text: '//reset' })
  assert.equal(context.host.prompts.length, 1)
})
