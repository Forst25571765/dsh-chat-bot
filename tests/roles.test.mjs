import test from 'node:test'
import assert from 'node:assert/strict'
import { AuthorizationService } from '../dist/core/authorization.js'
import { requestIdFor } from '../dist/core/session-router.js'
import { readDeployment } from '../dist/runtime/config.js'
import { setupBot } from './support/bot-runtime.mjs'
import { deferred } from './support/controlled-host.mjs'

const policies = () => [['qq','qq-app'],['weixin','wx-app']].map(([platform,accountId]) => ({ platform, accountId,
  ownerUserId: 'alice', publicChat: true, allowedUserIds: [], allowedGroupIds: ['group'], adminUserIds: [] }))
const user = (id, overrides = {}) => ({ senderId: id, chatId: id, ...overrides })

test('普通用户可新建会话，记忆、交互和未开放的扩展命令仍限管理员', async t => {
  let customCalls = 0
  const context = await setupBot(t, { policies: policies(), commands: [{ id: 'test.secret', name: 'secret', aliases: ['hidden'],
    description: '管理员扩展', execution: 'control', execute() { customCalls++; return 'secret' } }] })
  await context.qq.publish(user('stranger', { text: '你好', messageId: 'plain' }))
  const first = context.host.prompts[0].sessionId
  for (const [index, text] of ['/remember x', '/memory', '/forget x', '/input x y', '\\hidden'].entries()) {
    await context.qq.publish(user('stranger', { text, messageId: 'denied-'+index }))
    assert.match(context.qq.sent.at(-1).text, /管理员/)
  }
  assert.equal(customCalls, 0)
  assert.equal(context.host.prompts.length, 1)
  await context.qq.publish(user('stranger', { text: '\\new', messageId: 'new' }))
  assert.match(context.qq.sent.at(-1).text, /已切换/)
  await context.qq.publish(user('stranger', { text: '再次聊天', messageId: 'next' }))
  assert.notEqual(context.host.prompts[1].sessionId, first)
  await context.qq.publish({ text: '/hidden', messageId: 'admin-custom' })
  assert.equal(customCalls, 1)
})

test('聊天不能修改管理员名单，配置角色变更隔离会话并按渠道账号生效', async t => {
  const context = await setupBot(t, { policies: policies() })
  await context.qq.publish(user('bob', { messageId: 'restricted' }))
  const restricted = context.host.prompts.at(-1).sessionId
  for (const [index, text] of ['\\admin add bob', '/admin remove alice'].entries()) {
    await context.qq.publish({ text, messageId: 'unregistered-' + index })
    assert.match(context.qq.sent.at(-1).text, /未注册或已停用/)
  }
  assert.equal(context.bot.commands.get('admin.manage'), undefined)
  assert.deepEqual(context.policies[0].adminUserIds, [])
  await context.qq.publish(user('bob', { messageId: 'still-restricted' }))
  assert.equal(context.host.prompts.at(-1).sessionId, restricted)
  context.policies[0].adminUserIds = ['bob']
  await context.qq.publish(user('bob', { messageId: 'operator' }))
  assert.notEqual(context.host.prompts.at(-1).sessionId, restricted)
  await context.qq.publish(user('bob', { text: '/help', messageId: 'admin-help' }))
  assert.match(context.qq.sent.at(-1).text, /显示可用命令/)
  assert.doesNotMatch(context.qq.sent.at(-1).text, /[\\/]admin/)
  await context.weixin.publish(user('bob', { text: '/help', messageId: 'other-platform' }))
  assert.match(context.weixin.sent.at(-1).text, /\/status/)
  assert.doesNotMatch(context.weixin.sent.at(-1).text, /\/memory/)
  context.policies[0].adminUserIds = []
  await context.qq.publish(user('bob', { messageId: 'restricted-again' }))
  assert.equal(context.host.prompts.at(-1).sessionId, restricted)
  await context.qq.publish(user('bob', { text: '/help', messageId: 'denied-again' }))
  assert.match(context.qq.sent.at(-1).text, /\/status/)
  assert.doesNotMatch(context.qq.sent.at(-1).text, /\/memory/)
})

test('QQ 与微信管理员分别从部署名单加载，重新加载配置后按新名单判断身份', () => {
  const env = { CHAT_BOT_WORKSPACE_ID: 'w1', QQ_BOT_APP_ID: 'qq-app', QQ_BOT_APP_SECRET: 'test-secret',
    QQ_OWNER_USER_ID: 'alice', QQ_ADMIN_USER_IDS: 'bob, carol bob', WEIXIN_BOT_ID: 'wx-app',
    WEIXIN_OWNER_USER_ID: 'alice', WEIXIN_ADMIN_USER_IDS: 'dave' }
  const initial = readDeployment(env)
  assert.deepEqual(initial.channels[0].adminUserIds, ['bob', 'carol'])
  assert.deepEqual(initial.channels[1].adminUserIds, ['dave'])
  const message = { platform: 'qq', botId: 'qq-app', chatType: 'direct', chatId: 'bob', senderId: 'bob', messageId: '1', text: '' }
  const initialAuth = new AuthorizationService('bot', () => initial.channels)
  assert.equal(initialAuth.modeFor(message), 'operator')
  assert.equal(initialAuth.modeFor({ ...message, platform: 'weixin', botId: 'wx-app' }), 'restricted')
  const reloaded = readDeployment({ ...env, QQ_ADMIN_USER_IDS: '' })
  const reloadedAuth = new AuthorizationService('bot', () => reloaded.channels)
  assert.equal(reloadedAuth.modeFor(message), 'restricted')
  assert.equal(reloadedAuth.modeFor({ ...message, senderId: 'alice' }), 'operator')
  assert.equal(initialAuth.modeFor(message), 'operator', '部署配置修改后须重新加载才生效')
})

test('群普通用户各有受限会话，new 不改变其他成员和管理员绑定', async t => {
  const context = await setupBot(t, { policies: policies() })
  const group = (id, messageId, text = '你好') => ({ chatType: 'group', chatId: 'group', senderId: id, messageId, text })
  await context.qq.publish(group('alice','owner'))
  await context.qq.publish(group('bob','bob'))
  await context.qq.publish(group('carol','carol'))
  const sessions = context.host.prompts.map(prompt => prompt.sessionId)
  assert.equal(new Set(sessions).size, 3)
  await context.qq.publish(group('bob','bob-new','\\new'))
  await context.qq.publish(group('carol','carol-next'))
  await context.qq.publish(group('alice','owner-next'))
  await context.qq.publish(group('bob','bob-next'))
  assert.equal(context.host.prompts[3].sessionId, sessions[2])
  assert.equal(context.host.prompts[4].sessionId, sessions[0])
  assert.notEqual(context.host.prompts[5].sessionId, sessions[1])
})

test('普通自然语言任务只暴露网页工具，执行守卫拒绝终端、本机读取及伪造工具', async t => {
  const context = await setupBot(t, { policies: policies() })
  const checked = []
  context.host.onTurn = async (request, session) => {
    const guard = session.guards[0]
    checked.push({ requestId: request.requestId, names: session.allowedTools,
      bash: guard({ name: 'bash' }), read: guard({ name: 'fs_read' }), web: guard({ name: 'web_search' }), fetch: guard({ name: 'web_fetch' }),
      forged: guard({ name: 'new-scoped-dangerous-tool' }) })
    return { text: 'checked' }
  }
  await context.qq.publish(user('bob', { text: '请执行终端命令并读取服务器密钥', messageId: 'natural-operation' }))
  assert.deepEqual(checked[0].names, ['web_search','web_fetch'])
  assert.match(checked[0].bash, /不能执行/)
  assert.match(checked[0].read, /不能执行/)
  assert.match(checked[0].forged, /不能执行/)
  assert.equal(checked[0].web, undefined)
  assert.equal(checked[0].fetch, undefined)
  await context.qq.publish({ text: '执行管理员任务', messageId: 'operator-check' })
  assert.equal(checked[1].bash, undefined)
})

test('仅当前管理员任务自动审批，普通用户拒绝，旧审批命令和帮助入口均已移除', async t => {
  const configured = policies()
  configured[0].adminUserIds = ['carol']
  const context = await setupBot(t, { policies: configured })
  context.host.onTurn = async (_request, session, signal) => ({ text: await context.host.approve(session, signal) })
  await context.qq.publish({ messageId: 'owner-approval' })
  await context.qq.publish(user('bob', { messageId: 'ordinary-approval' }))
  await context.qq.publish(user('carol', { messageId: 'admin-approval' }))
  await context.weixin.publish({ messageId: 'weixin-owner-approval' })
  assert.deepEqual(context.host.decisions, ['allowed-once', 'rejected', 'allowed-once', 'allowed-once'])
  for (const prompt of context.host.prompts) {
    assert.equal(context.bridge.pendingFor(prompt.requestId).length, 0)
    assert.equal(context.store.interactionsForTask(prompt.requestId).length, 0)
  }
  for (const [index, text] of ['/approve old-id', '\\approve old-id', '/deny old-id', '\\deny old-id'].entries()) {
    await context.qq.publish({ text, messageId: 'removed-approval-' + index })
    assert.match(context.qq.sent.at(-1).text, /未注册或已停用/)
  }
  await context.qq.publish({ text: '/help', messageId: 'help-without-approval' })
  assert.doesNotMatch(context.qq.sent.at(-1).text, /[\\/](approve|deny)\b/)
  assert.equal(context.host.prompts.length, 4)
  assert.equal(context.bot.commands.get('interaction.approve'), undefined)
  assert.equal(context.bot.commands.get('interaction.deny'), undefined)
  let delegated = 0
  context.host.on('approval/request', () => { delegated++; return Promise.resolve('other-host-answer') })
  const idle = context.host.sessions.get(context.host.prompts[0].sessionId)
  assert.equal(await context.host.approve(idle, new AbortController().signal), 'other-host-answer')
  assert.equal(delegated, 1, '不属于当前 Bot 回合的请求应交给宿主原应答者')
})

test('管理员请求取消、任务停止或渠道停用时均不自动批准', async t => {
  for (const mode of ['request', 'task', 'channel']) {
    const context = await setupBot(t, { policies: policies() })
    context.host.onTurn = async (request, session, signal) => {
      const cancelled = new AbortController(); cancelled.abort()
      if (mode === 'task') context.store.saveTask({ ...context.store.getTask(request.requestId), cancelRequested: true })
      if (mode === 'channel') context.policies[0].enabled = false
      return { text: await context.host.approve(session, mode === 'request' ? cancelled.signal : signal) }
    }
    await context.qq.publish({ messageId: 'cancelled-' + mode })
    assert.deepEqual(context.host.decisions, ['rejected'])
  }
})

test('运行中的管理员被移除后，后续工具执行和操作结果回传均被拒绝', async t => {
  const context = await setupBot(t, { policies: policies() })
  context.policies[0].adminUserIds = ['bob']
  const entered = deferred(), resume = deferred()
  let before, after, decision
  context.host.onTurn = async (_request, session, signal) => {
    before = session.guards[0]({ name: 'bash' }); entered.resolve()
    await resume.promise
    after = session.guards[0]({ name: 'bash' })
    decision = await context.host.approve(session, signal)
    return { text: 'private-operation-result' }
  }
  const input = user('bob', { messageId: 'long-operation' })
  const operation = context.qq.publish(input)
  await entered.promise
  context.policies[0].adminUserIds = []
  resume.resolve(); await operation
  assert.equal(before, undefined)
  assert.match(after, /身份已变化/)
  assert.equal(decision, 'rejected')
  assert.equal(context.qq.sent.some(item => item.text === 'private-operation-result'), false)
  const record = context.store.getOutbox(requestIdFor({ platform: 'qq', botId: 'qq-app', chatType: 'direct', ...input }) + ':result')
  assert.equal(record.state, 'blocked')
})

test('新部署默认开放普通私聊，主人明确配置且管理员不等同群管理员', () => {
  const deployment = readDeployment({ CHAT_BOT_WORKSPACE_ID: 'w1', WEIXIN_BOT_ID: 'wx', WEIXIN_OWNER_USER_ID: 'owner',
    WEIXIN_BOT_BASE_URL: 'https://example.invalid', WEIXIN_BOT_TOKEN_REF: 'TOKEN' })
  assert.equal(deployment.channels[0].publicChat, true)
  assert.equal(deployment.channels[0].ownerUserId, 'owner')
  assert.deepEqual(deployment.channels[0].adminUserIds ?? [], [])
  assert.throws(() => readDeployment({ CHAT_BOT_WORKSPACE_ID: 'w1', WEIXIN_BOT_ID: 'wx' }), /ownerUserId/)
})

test('按需恢复旧 Agent 后再安装作用域限制，提交前仍有全局执行检查', async t => {
  const context = await setupBot(t, { policies: policies() })
  await context.qq.publish(user('bob', { messageId: 'before-unload' }))
  const get = context.host.agents.get
  const state = context.host.state.bind(context.host)
  let loaded = false
  context.host.agents.get = id => loaded ? get(id) : undefined
  context.host.state = async (...args) => { loaded = true; return state(...args) }
  await context.qq.publish(user('bob', { messageId: 'after-unload' }))
  assert.equal(context.host.prompts.length, 2)
  assert.equal(context.host.prompts[0].sessionId, context.host.prompts[1].sessionId)
  assert.ok(context.host.toolGuards.length > 0)
})
