import test from 'node:test'
import assert from 'node:assert/strict'
import { readCoreBotConfig } from '../dist/runtime/config.js'
import { requestIdFor } from '../dist/core/session-router.js'
import { setupBot } from './support/bot-runtime.mjs'
import { deferred, message, setup } from './support/controlled-host.mjs'

const signal = new AbortController().signal
const member = (senderId, text, messageId, overrides) => ({ text, messageId, senderId, chatId: senderId, chatType: 'direct', ...overrides })

async function send(channel, input) {
  const count = channel.sent.length
  await channel.publish(input)
  assert.equal(channel.sent.length, count + 1)
  return channel.sent.at(-1).text
}

test('主人查询全量会话，授权成员仅限本渠道自己的 Bot 会话和旧绑定', async t => {
  const history = { timeZone: 'Asia/Shanghai', grants: [{ platform: 'qq', accountId: 'qq-app', userId: 'bob' }] }
  const { qq, weixin, host, store, policies, bot } = await setupBot(t, {
    config: { history, commands: { access: { 'task.result': 'user' } } },
  })
  policies[0].adminUserIds.push('carol')
  host.onTurn = async ({ content }) => ({ text: '截止时间原文 ' + content.at(-1).text })
  host.eventTime = () => Date.parse('2025-01-01T16:10:00Z')
  const alice = member('alice', '预算主人', 'alice')
  const bob = member('bob', '预算成员', 'bob')
  const shared = member('alice', '预算共享群', 'group', { chatType: 'group', chatId: 'group' })
  const personalGroup = member('bob', '预算个人群', 'bob-group', { chatType: 'group', chatId: 'group' })
  for (const value of [alice, bob, shared, personalGroup]) await send(qq, value)
  await send(weixin, member('bob', '预算微信', 'bob-wx'))
  const taskFor = value => store.getTask(requestIdFor({ ...value, platform: 'qq', botId: 'qq-app' }))
  const aliceId = taskFor(alice).session.sessionId
  const bobId = taskFor(bob).session.sessionId
  store.saveBinding({ ...store.bindingForSession(bobId), ownerId: undefined })
  const sharedId = taskFor(shared).session.sessionId
  const native = await host.create({ workspaceId: 'native-workspace', sessionId: 'desktop-session' })
  host.titles.set(native.sessionId, '预算电脑主题')
  await host.prompt({ sessionId: native.sessionId, requestId: 'desktop-first', principal: { kind: 'owner' },
    content: [{ type: 'text', text: '原生 DSH 项目' }] })
  await host.sessions.get(native.sessionId).done

  assert.match(await send(qq, member('bob', '/new', 'bob-new')), /已切换/)
  assert.match(await send(qq, member('bob', '/history current', 'bob-no-current')), /还没有会话/)
  const all = await send(qq, member('alice', '/history 2025-01-02 预算电脑主题 --extract 截止时间', 'alice-extract'))
  assert.match(all, /desktop-session/)
  assert.match(all, /助手原文\n截止时间原文 原生 DSH 项目/)
  const own = await send(qq, member('bob', '/history 2025-01-02 预算', 'bob-history'))
  assert.ok(own.includes(bobId) && own.includes(taskFor(personalGroup).session.sessionId))
  assert.ok(!own.includes(aliceId) && !own.includes(sharedId) && !own.includes(native.sessionId))
  assert.match(await send(qq, member('bob', '/history 2025-01-01 预算', 'bob-prior-day')), /没有找到/)
  assert.match(await send(qq, member('alice', '/history read ' + bobId + ' 截止时间', 'alice-read-bob')), /截止时间原文 预算成员/)
  assert.match(await send(qq, member('alice', '/history read ' + sharedId, 'alice-read-group')), /预算共享群/)
  assert.match(await send(qq, member('alice', '/resume ' + bobId, 'alice-cannot-resume-bob')), /可继续的范围/)
  for (const [index, id] of [aliceId, sharedId, native.sessionId].entries()) {
    assert.match(await send(qq, member('bob', '/history read ' + id, 'bob-forbidden-' + index)), /没有可访问/)
  }
  const alias = own.match(/H[\da-f]{10}-1/u)?.[0]
  assert.ok(alias)
  assert.match(await send(qq, member('alice', '/history read ' + alias, 'stolen-alias')), /候选号.*不可用/)
  assert.match(await send(qq, member('bob', '/resume ' + bobId, 'bob-read-only')), /相应授权/)
  assert.match(await send(weixin, member('bob', '/history', 'no-cross-channel-grant')), /相应授权/)
  assert.match(await send(qq, member('carol', '/history', 'extra-admin')), /相应授权/)
  assert.match(await send(qq, member('alice', '/history', 'group-history', { chatType: 'group', chatId: 'group' })), /私聊/)

  history.grants[0].resume = true
  assert.match(await send(qq, member('bob', '/resume ' + bobId, 'bob-resume')), /已切换/)
  const followup = member('bob', '接着聊预算', 'bob-followup')
  await send(qq, followup)
  const result = taskFor(followup)
  assert.equal(result.session.sessionId, bobId)
  const delayed = await bot.application.handler(message({ botId: 'qq-app',
    ...member('bob', '/result ' + result.requestId, 'bob-replay-result') }), signal)
  assert.match(delayed.text, /接着聊预算/)
  history.grants[0].resume = false
  assert.equal(await delayed.sending(signal), false)
  assert.match(await send(qq, member('bob', '撤权后追问', 'bob-revoked')), /相应授权/)
  assert.match(await send(qq, member('bob', '/new', 'bob-unbind')), /已切换/)
})

test('原生会话可以跨工作区接续并在重启后保留选择，电脑端仍按宿主处理工具和审批', async t => {
  const hostContext = setup(t)
  const { host } = hostContext
  const desktop = await host.create({ workspaceId: 'desktop-workspace', sessionId: 'dsh-native' })
  const native = host.sessions.get(desktop.sessionId)
  const desktopPrompt = async (requestId, text) => {
    await host.prompt({ sessionId: desktop.sessionId, requestId, principal: { kind: 'owner' }, content: [{ type: 'text', text }] })
  }
  const decisions = []
  host.onTurn = async (request, session, turnSignal) => {
    if (session === native) {
      const execution = { agent: native.agent, name: 'bash' }
      const guards = [...(host.toolGuards ?? []), ...(native.guards ?? [])]
      assert.deepEqual(guards.map(guard => guard(execution)).filter(Boolean), [])
      decisions.push(await host.approve(native, turnSignal))
    }
    return { text: request.content.at(-1).text + '已完成' }
  }
  const deliver = async (text, messageId) => (await hostContext.deliver([message({ text, messageId })]))[0]?.text
  await desktopPrompt('original-desktop', '电脑先工作')
  await native.done
  await deliver('原本的 Bot 会话', 'original-bot')
  const botId = hostContext.router.currentSession(hostContext.router.keyFor(message())).sessionId
  assert.match(await deliver('/resume ' + desktop.sessionId, 'switch-native'), /已切换/)
  hostContext.restart()
  assert.match(await deliver('/history current', 'after-restart'), /dsh-native/)
  assert.match(await deliver('手机接着聊', 'mobile-followup'), /手机接着聊已完成/)
  const mobile = hostContext.store.getTask(requestIdFor(message({ messageId: 'mobile-followup' })))
  assert.equal(mobile.session.sessionId, desktop.sessionId)
  assert.equal(mobile.outcome.task.workspaceId, 'desktop-workspace')
  await desktopPrompt('back-desktop', '回电脑继续')
  await native.done
  assert.deepEqual(decisions, ['unavailable', 'allowed-once', 'unavailable'])
  assert.match(await deliver('/resume ' + botId, 'back-to-bot'), /已切换/)
  await deliver('/resume ' + desktop.sessionId, 'switch-native')
  assert.match(await deliver('/history current', 'check-repeated-command'), new RegExp(botId))
})

test('原生目标运行时拒绝切换，延迟到达的全量历史回执在主人降为本人范围后不发送', async t => {
  const history = { grants: [{ platform: 'qq', accountId: 'qq-app', userId: 'alice' }] }
  const { host, bot, qq, policies } = await setupBot(t, { config: { history } })
  const native = await host.create({ workspaceId: 'w1', sessionId: 'busy-desktop' })
  const release = deferred()
  host.onTurn = async () => { await release.promise; return { text: '结束' } }
  await host.prompt({ sessionId: native.sessionId, requestId: 'running-native', content: [{ type: 'text', text: '项目进行中' }] })
  try { assert.match(await send(qq, member('alice', '/resume ' + native.sessionId, 'switch-busy')), /仍有任务/) }
  finally { release.resolve(); await host.sessions.get(native.sessionId).done }
  const pending = await bot.application.handler(message({ botId: 'qq-app', messageId: 'delayed-history', text: '/history 项目' }), signal)
  assert.match(pending.text, /busy-desktop/)
  policies[0].adminUserIds.push('alice')
  policies[0].ownerUserId = 'new-owner'
  assert.equal(bot.auth.historyScope(message({ botId: 'qq-app' })), 'own_bot')
  assert.equal(await pending.sending(signal), false)
})

test('长消息摘录显示命中段落，聊天原文排除工具调用参数和 Bot 注入的资料', async t => {
  const { host, qq } = await setupBot(t)
  await send(qq, member('alice', '/remember hidden-reference-marker', 'remember-reference'))
  host.onTurn = async (request, session) => {
    assert.ok(request.content.some(part => part.text.includes('hidden-reference-marker')))
    host.event(session, 'tool/call', { name: 'private-tool', arguments: 'hidden-argument-marker' })
    return { text: '前'.repeat(1300) + '最终截止时间是周四。' }
  }
  await send(qq, member('alice', '排期详情', 'schedule'))
  assert.match(await send(qq, member('alice', '/history 排期 --extract 最终截止时间', 'excerpt')), /最终截止时间是周四/)
  assert.match(await send(qq, member('alice', '/history hidden-reference-marker', 'reference-not-visible')), /没有找到/)
  assert.match(await send(qq, member('alice', '/history hidden-argument-marker', 'arguments-not-visible')), /没有找到/)
})

test('历史功能配置支持时区和逐渠道授权，拒绝无效的范围配置', () => {
  const env = { CHAT_BOT_WORKSPACE_ID: 'w1', CHAT_BOT_HISTORY: '{"timeZone":"Asia/Shanghai","grants":[{"platform":"qq","accountId":"app","userId":"bob","resume":true}]}' }
  assert.equal(readCoreBotConfig(env).history.grants[0].resume, true)
  for (const value of [null, { timeZone: 'Invalid/Zone' }, { grants: [{ platform: 'qq', accountId: 'app', userId: '*' }] },
    { grants: [{ platform: 'qq', accountId: 'app', userId: 'bob', resume: 'true' }] }]) {
    assert.throws(() => readCoreBotConfig({ ...env, CHAT_BOT_HISTORY: JSON.stringify(value) }), /CHAT_BOT_HISTORY/)
  }
})
