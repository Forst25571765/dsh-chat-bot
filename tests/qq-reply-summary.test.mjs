import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { dispatchEvent } from '@tencent-connect/qqbot-nodejs/protocol'
import { runBot } from '../dist/core/bot.js'
import { ChannelRegistry } from '../dist/core/channels.js'
import { requestIdFor } from '../dist/core/session-router.js'
import { QqAdapter } from '../dist/channels/qq/adapter.js'
import { address, message, setup } from './support/controlled-host.mjs'

function connect(t, context) {
  const client = new EventEmitter()
  const sent = []
  client.sendText = async (target, text) => {
    const index = sent.length + 1
    const receipt = { id: 'out-' + index, ext_info: { ref_idx: 'ref-' + index } }
    sent.push({ ...receipt, text, target })
    return receipt
  }
  client.start = signal => new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
  const controller = new AbortController()
  const channel = new QqAdapter('app', client, { info() {}, warn() {}, error() {} })
  const running = runBot(channel, (...args) => context.bot.handler(...args), controller.signal)
  t.after(async () => { controller.abort(); await running })
  let seq = 0
  const send = async (content, ref, sender = 'alice', id = 'in-' + ++seq) => {
    const target = { scope: 'c2c', targetId: sender, msgId: id }
    const event = dispatchEvent('C2C_MESSAGE_CREATE', { id, content, author: { user_openid: sender }, timestamp: new Date().toISOString(),
      ...(typeof ref === 'string' ? { message_type: 103, message_scene: { ext: ['ref_msg_idx=' + ref] } } : ref) }, 'app')
    const previous = sent.length
    await Promise.all(client.listeners('message').map(receive => receive({}, { ...event.msg, replyTarget: target })))
    return sent.length > previous ? sent.at(-1) : undefined
  }
  return Object.assign(send, { channel, sent })
}

test('回复先前的摘要取回同一份答案，跨任务和重启可用，重复事件不重复投递', async t => {
  const context = setup(t)
  const send = connect(t, context)
  const source = '分析背景。'.repeat(180) + '\n\n结论：配置需要更新。\n\n依据：启动日志有 3 次重试。\n\n建议：更新后重试。'
  context.host.onTurn = async () => ({ text: context.host.prompts.length === 1 ? source : '另一份答案' })
  const first = await send('请分析')
  assert.match(first.text, /摘要[\s\S]*配置需要更新[\s\S]*展开/)
  assert.doesNotMatch(first.text, /3 次重试|正文|下一页/)
  assert.ok([...first.text].length < 200)
  assert.equal((await send('其他问题')).text, '另一份答案')
  context.restart()
  assert.doesNotMatch((await send('展开', first.ext_info.ref_idx, 'bob')).text, /分析背景/)
  assert.doesNotMatch((await send('展开', 'unknown')).text, /分析背景/)
  const detail = await send('展开', first.ext_info.ref_idx, 'alice', 'read-one')
  assert.match(detail.text, /^详细摘要\n[\s\S]*3 次重试[\s\S]*更新后重试/)
  assert.doesNotMatch(detail.text, /分析背景|下一页|回复本条/)
  assert.ok([...detail.text].length < 400)
  assert.equal(await send('展开', first.ext_info.ref_idx, 'alice', 'read-one'), undefined)
  const again = await send('展开', first.ext_info.ref_idx)
  assert.equal(again.text, detail.text)
  assert.match((await send('展开', detail.ext_info.ref_idx)).text, /已是详细摘要[\s\S]*DSH/)
  assert.equal(context.host.prompts.length, 2)
})

test('恢复投递的摘要也能展开，普通用户可读自己的详细摘要', async t => {
  const context = setup(t)
  context.host.onTurn = async () => ({ text: '需要检查配置。'.repeat(95) + '\n\n结论：先查版本。' })
  const input = message({ chatId: 'bob', senderId: 'bob' })
  const packet = await context.bot.handler(input, AbortSignal.timeout(3000), { replyAddress: address(input) })
  assert.match(packet.text, /摘要/)
  context.restart()
  const send = connect(t, context)
  const registry = new ChannelRegistry([{ platform: 'qq', accountId: 'app', adapter: send.channel,
    authorization: { platform: 'qq', accountId: 'app', allowedUserIds: ['bob'], allowedGroupIds: [] } }])
  registry.ready('qq', 'app')
  await context.bot.recoverOnce(registry, AbortSignal.timeout(3000))
  const [summary] = send.sent
  assert.match(summary.text, /先查版本/)
  assert.match((await send('展开', { message_reference: { message_id: summary.id } }, 'bob')).text, /^详细摘要[\s\S]*需要检查配置/)
  assert.match((await send('展开', { message_scene: { ext: ['msg_idx=' + summary.ext_info.ref_idx] } }, 'bob')).text, /回复那条/)
  assert.equal(context.host.prompts.length, 1)
})

test('重新取回的旧结果可按引用阅读，切换工作区后不能取出原项目的正文', async t => {
  const context = setup(t, { workspaceIds: ['w2'] })
  const original = context.host.workspaces.get
  context.host.workspaces.get = id => id === 'w2' ? { title: '第二项目', sessionIds: [] } : original(id)
  context.host.onTurn = async () => ({ text: '第一项目的正文。'.repeat(70) + '\n\n结论：只读当前工作区。' })
  const send = connect(t, context)
  await send('分析一遍')
  const result = await send('/result')
  assert.match(result.text, /^任务 [^\n]+\n摘要/)
  const quoted = { message_type: 103, msg_elements: [{ msg_idx: result.ext_info.ref_idx }] }
  assert.match((await send('展开', quoted)).text, /^详细摘要[\s\S]*第一项目的正文/)
  await send('/ws use w2')
  assert.match((await send('展开', quoted)).text, /原工作区/)
  await send('/ws use w1')
  assert.match((await send('展开', quoted)).text, /^详细摘要[\s\S]*第一项目的正文/)
  assert.equal(context.host.prompts.length, 1)
})

test('旧 QQ 兼容入口只给 QQ 私聊装配摘要策略，微信适配器另测', async t => {
  const config = { channels: ['qq', 'weixin'].map(platform => ({ platform, accountId: 'app',
    allowedUserIds: ['alice'], allowedGroupIds: ['group'], ownerUserId: 'alice' })) }
  const context = setup(t, config)
  const source = '## 原来的排版\n\n' + '这是正文。'.repeat(95)
  context.host.onTurn = async () => ({ text: source })
  for (const scope of [{ platform: 'weixin' }, { chatType: 'group', chatId: 'group' }]) {
    const [initial] = await context.deliver([message({ ...scope, messageId: 'ask' })])
    assert.equal(initial.text, source)
    const [another] = await context.deliver([message({ ...scope, messageId: 'word', text: '展开' })])
    assert.equal(another.text, source)
  }
  assert.equal(context.host.prompts.length, 4)
})

test('旧版已发送的摘要和中间页重启后都打开同一条详细摘要', async t => {
  const context = setup(t)
  context.host.onTurn = async () => ({ text: '背景。'.repeat(160) + '\n\n结论：测试通过。\n\n依据：运行了 14 个用例。' })
  const input = message()
  await context.deliver([input])
  const taskId = requestIdFor(input)
  const task = context.store.getTask(taskId)
  for (const [offset, kind] of [[0, 'command'], [201, 'page']]) {
    const id = 'old-' + offset
    context.store.enqueueOutbox({ id, taskId, routeKey: task.routeKey, message: input, kind,
      state: 'sent', nextOffset: offset, text: '旧回复：回复本条「展开」看正文。' })
    context.store.putReplyContext({ id: JSON.stringify(['answer-page', 'qq', 'app', 'direct', 'alice', '', 'alice', 'idx:' + id]),
      platform: 'qq', accountId: 'app', chatId: 'alice', messageId: id, data: id, receivedAt: Date.now() })
  }
  context.restart()
  const send = connect(t, context)
  const first = await send('展开', 'old-0')
  assert.match(first.text, /^详细摘要[\s\S]*14 个用例/)
  assert.equal((await send('展开', 'old-201')).text, first.text)
  assert.equal(context.host.prompts.length, 1)
})

test('一条内的长代码按原样发送，超长原文给出 DSH 会话位置', async t => {
  const context = setup(t)
  const send = connect(t, context)
  const code = '```js\r\n' + 'console.log("**原文**");\r\n'.repeat(23) + '```'
  const tooLong = code.repeat(3)
  context.host.onTurn = async () => ({ text: context.host.prompts.length === 1 ? code : tooLong })
  assert.equal((await send('给个例子')).text, code)
  const result = await send('逐字给我完整代码', undefined, 'alice', 'long-code')
  const task = context.store.getTask(requestIdFor(message({ messageId: 'long-code' })))
  assert.ok(result.text.includes(task.session.sessionId))
  assert.doesNotMatch(result.text, /展开|下一页|console\.log/)
  assert.ok(result.text.length < 150)
  assert.equal(task.outcome.text, tooLong)
})
