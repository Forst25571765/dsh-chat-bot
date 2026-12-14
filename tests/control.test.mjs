import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { requestIdFor } from '../dist/core/session-router.js'
import { BotStore } from '../dist/storage/bot-store.js'
import { setup, message, address, deferred, until } from './support/controlled-host.mjs'

const group = (overrides = {}) => message({ chatType: 'group', chatId: 'group', ...overrides })
const taskRef = task => ({ workspaceId: task.session.route.workspaceId, sessionId: task.session.sessionId, runId: task.requestId })
const recovered = () => {
  const sent = []
  return { sent, channel: { async listen() {}, restore: target => async text => { sent.push({ target, text }) } } }
}

test('/new 延迟创建新 Session，保留历史；命令重投及重启不会再次切换', async t => {
  const context = setup(t)
  await context.deliver([message()])
  const first = context.host.prompts[0].sessionId
  const command = message({ messageId: 'new', text: '/new' })
  assert.match((await context.deliver([command]))[0].text, /已切换/)
  assert.equal(context.host.creates.length, 1)
  context.restart()
  assert.deepEqual(await context.deliver([command]), [])
  await context.deliver([message({ messageId: 'm2' })])
  const second = context.host.prompts[1].sessionId
  assert.notEqual(first, second)
  assert.equal(context.store.bindingHistory(context.router.keyFor(message()))[0].session.sessionId, first)
  await context.deliver([message()])
  assert.equal(context.host.prompts.length, 2)
})

test('DSH 删除空闲的普通会话后，/new 可解除失效绑定，下一条消息才创建新会话', async t => {
  const context = setup(t)
  const { host } = context
  const key = context.router.keyFor(message())
  await context.deliver([message()])
  const old = host.prompts[0].sessionId
  host.sessions.delete(old)
  host.list = async () => ({ items: [] })
  assert.match((await context.deliver([message({ messageId: 'stale' })]))[0].text, /原会话已不存在/)
  assert.equal(context.store.getBinding(key).session.sessionId, old)
  const reset = message({ messageId: 'reset', text: '/new' })
  assert.match((await context.deliver([reset]))[0].text, /已切换/)
  assert.equal(host.creates.length, 1)
  assert.equal(context.store.bindingHistory(key)[0].session.sessionId, old)
  context.restart()
  assert.deepEqual(await context.deliver([reset]), [])
  await context.deliver([message({ messageId: 'fresh' })])
  assert.equal(host.prompts.length, 2)
  assert.notEqual(host.prompts[1].sessionId, old)
  assert.equal(context.store.getTask(requestIdFor(message())).phase, 'finished')
})

test('/new 不解除已迁移、已归档、仍有待处理任务或无法确认已删除的普通会话', async t => {
  const context = setup(t)
  const { host, store } = context
  await context.deliver([message()])
  const key = context.router.keyFor(message())
  const task = store.getTask(requestIdFor(message()))
  const id = task.session.sessionId
  async function expectBound(messageId) {
    const [reply] = await context.deliver([message({ messageId, text: '/new' })])
    assert.doesNotMatch(reply.text, /已切换/)
    assert.equal(store.getBinding(key).state, 'ready')
    assert.equal(store.getBinding(key).session.sessionId, id)
    assert.deepEqual(store.bindingHistory(key), [])
  }
  host.sessions.get(id).workspaceId = 'w2'
  await expectBound('moved')
  host.sessions.delete(id)
  host.workspaces.archivedSessionIds = [id]
  await expectBound('archived')
  host.workspaces.archivedSessionIds = []
  host.list = async () => ({ items: [{ sessionId: id }] })
  await expectBound('still-present')
  host.list = async () => { throw new Error('temporary host failure') }
  await expectBound('unavailable')
  host.list = async () => {
    store.setOutboxState(task.requestId + ':result', 'ready')
    return { items: [] }
  }
  await expectBound('pending-reply')
  store.setOutboxState(task.requestId + ':result', 'sent')
  host.list = async () => ({ items: [] })
  store.saveTask({ ...task, phase: 'submitted', outcome: undefined })
  await expectBound('pending')
})

test('同一平台消息标识不能从任务变为控制命令，或从控制命令变为模型任务', async t => {
  const context = setup(t)
  await context.deliver([message()])
  const session = context.host.prompts[0].sessionId
  assert.match((await context.deliver([message({ text: '/new' })]))[0].text, /已用于任务/)
  assert.equal(context.store.getBinding(context.router.keyFor(message())).session.sessionId, session)
  await context.deliver([message({ messageId: 'command', text: '/help' })])
  assert.match((await context.deliver([message({ messageId: 'command', text: '请执行新的任务' })]))[0].text, /已用于控制命令/)
  assert.equal(context.host.prompts.length, 1)
})

test('普通成员 /new 仅重置自己的受限会话，不影响管理员的共享会话', async t => {
  for (const mode of ['shared', 'per-user']) {
    const context = setup(t, { groupSessionMode: mode })
    await context.deliver([group(), group({ senderId: 'bob', messageId: 'b1' })])
    const alice = context.store.getBinding(context.router.keyFor(group())).session.sessionId
    const reply = await context.deliver([group({ senderId: 'bob', messageId: 'new', text: '/new' })])
    assert.match(reply[0].text, /已切换/)
    assert.equal(context.store.getBinding(context.router.keyFor(group())).session.sessionId, alice)
    if (mode === 'shared') assert.match((await context.deliver([group({ messageId: 'admin-new', text: '/new' })]))[0].text, /已切换/)
  }
})

test('同一监听中 /status 与 /stop 绕过长任务队列，/new 在任务运行时立即拒绝', async t => {
  const context = setup(t)
  const latch = deferred()
  context.host.onTurn = async () => { await latch.promise; return { text: '完成' } }
  t.after(() => latch.resolve())
  const channel = await context.open()
  t.after(() => channel.close())
  const task = channel.publish(message())
  await until(() => context.host.prompts.length === 1)
  await channel.publish(message({ messageId: 'status', text: '/status' }))
  assert.match(channel.replies.at(-1).text, /运行中/)
  await channel.publish(message({ messageId: 'new', text: '/new' }))
  assert.match(channel.replies.at(-1).text, /运行|排队|当前会话/)
  await channel.publish(message({ messageId: 'stop', text: '/stop' }))
  await task
  assert.equal(context.host.cancellations.length, 1)
  assert.ok(channel.replies.some(value => /已请求停止/.test(value.text)))
  assert.ok(channel.replies.some(value => /该任务已停止/.test(value.text)))
})

test('共享群查询与停止只能定位本人任务，猜测其他人的 ID 不产生副作用', async t => {
  const context = setup(t, { adminUserIds: ['bob'] })
  const latch = deferred()
  context.host.onTurn = async () => { await latch.promise; return { text: 'done' } }
  t.after(() => latch.resolve())
  const channel = await context.open()
  t.after(() => channel.close())
  const running = channel.publish(group({ senderId: 'bob' }))
  await until(() => context.host.prompts.length)
  const id = requestIdFor(group({ senderId: 'bob' })).slice(-12)
  await channel.publish(group({ messageId: 'wrong', text: `/stop ${id}` }))
  await channel.publish(group({ messageId: 'read', text: `/status ${id}` }))
  assert.equal(context.host.cancellations.length, 0)
  assert.match(channel.replies.at(-1).text, /没有找到/)
  await channel.publish(group({ senderId: 'bob', messageId: 'own', text: `/stop ${id}` }))
  await running
  assert.equal(context.host.cancellations.length, 1)
})

test('最终同步回合检查阻止旧任务停止随后开始的其他回合', async t => {
  const context = setup(t)
  const latch = deferred()
  context.host.onTurn = async () => { await latch.promise; return { text: 'done' } }
  const signal = new AbortController().signal
  const session = await context.router.getOrCreate(message(), signal)
  const task = await context.gateway.submitTask({ session, message: message(), requestId: requestIdFor(message()) }, signal)
  const raw = context.host.sessions.get(session.sessionId)
  const oldTurn = raw.turn, oldOpen = raw.open
  context.host.beforeBoundary = value => { value.turn = oldTurn + 1; value.open = 999 }
  await assert.rejects(context.gateway.cancelTask(task, signal), error => error.code === 'TASK_NOT_ACTIVE')
  assert.equal(context.host.cancellations.length, 0)
  context.host.beforeBoundary = undefined
  raw.turn = oldTurn; raw.open = oldOpen
  latch.resolve(); await raw.done
})

test('原任务完成后 /stop 不影响同会话的新任务', async t => {
  const context = setup(t)
  await context.deliver([message()])
  const oldId = requestIdFor(message()).slice(-12)
  const latch = deferred()
  context.host.onTurn = async () => { await latch.promise; return { text: 'later' } }
  t.after(() => latch.resolve())
  const channel = await context.open()
  t.after(() => channel.close())
  const running = channel.publish(message({ messageId: 'm2' }))
  await until(() => context.host.prompts.length === 2)
  await channel.publish(message({ messageId: 'old-stop', text: `/stop ${oldId}` }))
  assert.equal(context.host.cancellations.length, 0)
  await channel.publish(message({ messageId: 'current-stop', text: '/stop' }))
  await running
})

test('尚在宿主输入队列中的任务按自己的队列项移除，不取消其他活动回合', async t => {
  const context = setup(t)
  let queued = []
  const originalState = context.host.state.bind(context.host)
  context.host.state = async (request, signal) => ({ ...await originalState(request, signal), queue: queued, running: queued.length > 0 })
  context.host.prompt = async request => {
    context.host.prompts.push(request)
    queued = [{ id: 'owned-input', rpcId: request.requestId }]
    return { accepted: true }
  }
  const removed = []
  context.host.updateQueue = async request => { removed.push(request.itemId); queued = []; return { accepted: true } }
  const signal = new AbortController().signal
  const session = await context.router.getOrCreate(message(), signal)
  const task = await context.gateway.submitTask({ session, message: message(), requestId: requestIdFor(message()) }, signal)
  await context.gateway.cancelTask(task, signal)
  assert.deepEqual(removed, ['owned-input'])
  assert.deepEqual(context.host.cancellations, [])
  assert.equal((await context.gateway.getTask(task, signal)).state, 'cancelled')
})

test('宿主注入的 context 通知不视为排队任务，也不阻止新会话或普通消息', async t => {
  const context = setup(t)
  const original = context.host.state.bind(context.host)
  context.host.state = async (request, signal) => ({ ...await original(request, signal), queue: [{ id: 'context-only', placement: 'context' }] })
  const replies = await context.deliver([message()])
  assert.equal(replies[0].text, '完成')
  assert.match((await context.deliver([message({ messageId: 'new', text: '/new' })]))[0].text, /已切换/)
  assert.equal(context.host.prompts.length, 1)
})

test('补充输入精确回答宿主回调，跨用户和跨聊天回答被拒绝，旧回答不可重放', async t => {
  const context = setup(t, { allowedGroupIds: ['group', 'other'], adminUserIds: ['bob'] })
  context.host.onTurn = async (_request, session, signal) => ({ text: JSON.stringify(await context.host.ask(session, signal,
    [{ id: 'name', question: '名称？' }])) })
  const first = await context.deliver([group()])
  assert.match(first[0].text, /\/input input-/)
  const interaction = context.bridge.pendingFor(requestIdFor(group()))[0]
  const answered = group({ messageId: 'answer', text: `/input ${interaction.id} Alice` })
  assert.match((await context.deliver([{ ...answered, senderId: 'bob', messageId: 'wrong-user' }]))[0].text, /不属于/)
  assert.match((await context.deliver([{ ...answered, chatId: 'other', messageId: 'wrong-chat' }]))[0].text, /不属于/)
  assert.deepEqual(context.host.answers, [])
  assert.match((await context.deliver([answered]))[0].text, /已提交/)
  await context.host.sessions.values().next().value.done
  assert.equal(context.host.answers[0].answers[0].custom, 'Alice')
  assert.match((await context.deliver([{ ...answered, messageId: 'replay' }]))[0].text, /已完成|失效|过期/)
  assert.equal(context.host.answers.length, 1)
  context.restart()
  assert.deepEqual(await context.deliver([answered]), [])
})

test('旧审批命令不能回答补充问题，/stop 仍可取消等待', async t => {
  const context = setup(t)
  context.host.onTurn = async (_request, session, signal) => ({ text: JSON.stringify(await context.host.ask(session, signal,
    [{ id: 'name', question: '名称？' }])) })
  await context.deliver([message()])
  const interaction = context.bridge.pendingFor(requestIdFor(message()))[0]
  for (const command of ['approve', 'deny']) {
    const reply = await context.deliver([message({ messageId: command, text: `\\${command} ${interaction.id}` })])
    assert.match(reply[0].text, /未注册或已停用/)
    assert.equal(context.bridge.pendingFor(requestIdFor(message())).length, 1)
  }
  await context.deliver([message({ messageId: 'stop', text: '/stop' })])
  await context.host.sessions.values().next().value.done
  assert.deepEqual(context.host.answers, [])
  assert.equal(context.store.getInteraction(interaction.id).state, 'cancelled')
})

test('补充输入按问题 ID 验证，错误回答不关闭等待，合法回答恢复同一回合', async t => {
  const context = setup(t)
  context.host.onTurn = async (_request, session, signal) => ({ text: JSON.stringify(await context.host.ask(session, signal, [
    { id: 'name', question: '名称？' }, { id: 'choice', question: '选择？', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true },
  ])) })
  await context.deliver([message()])
  const interaction = context.bridge.pendingFor(requestIdFor(message()))[0]
  assert.match((await context.deliver([message({ messageId: 'bad', text: `/input ${interaction.id} {"name":"x"}` })]))[0].text, /每个问题/)
  assert.equal(context.bridge.pendingFor(requestIdFor(message())).length, 1)
  await context.deliver([message({ messageId: 'good', text: `/input ${interaction.id} {"name":"Alice","choice":["A","B"]}` })])
  await context.host.sessions.values().next().value.done
  assert.deepEqual(context.host.answers[0], { answers: [{ id: 'name', selected: [], custom: 'Alice' }, { id: 'choice', selected: ['A', 'B'] }] })
  assert.equal(context.host.prompts.length, 1)
})

test('timed 输入持有宿主等待声明，回答后释放；权限问题不接受任意自由文本', async t => {
  const context = setup(t)
  context.host.onTurn = async (_request, session, signal) => ({ text: JSON.stringify(await context.host.ask(session, signal, [
    { id: 'grant', question: '允许？', options: [{ label: '同意' }, { label: '拒绝' }], intent: { kind: 'approval' } },
  ], true)) })
  await context.deliver([message()])
  const interaction = context.bridge.pendingFor(requestIdFor(message()))[0]
  assert.equal(context.host.claims, 1)
  assert.match((await context.deliver([message({ messageId: 'bad', text: `/input ${interaction.id} 随便` })]))[0].text, /给定选项/)
  await context.deliver([message({ messageId: 'good', text: `/input ${interaction.id} 同意` })])
  await context.host.sessions.values().next().value.done
  await until(() => context.host.claims === 0)
})

test('已经进入宿主 wait 后新产生的交互会唤醒 QQ 等待，不等到 30 秒边界', async t => {
  const context = setup(t)
  const begin = deferred()
  context.host.onTurn = async (_request, session, signal) => { await begin.promise; return { text: JSON.stringify(await context.host.ask(session, signal,
    [{ id: 'name', question: '名称？' }])) } }
  const running = context.deliver([message()])
  await until(() => context.host.waitCalls > 0)
  begin.resolve()
  const replies = await running
  assert.match(replies[0].text, /\/input/)
  const interaction = context.bridge.pendingFor(requestIdFor(message()))[0]
  await context.deliver([message({ messageId: 'answer', text: `/input ${interaction.id} Alice` })])
  await context.host.sessions.values().next().value.done
})

test('补充问题完整展示，管理员审批直接通过且不生成手动提示', async t => {
  const context = setup(t)
  context.host.onTurn = async (_request, session, signal) => ({ text: JSON.stringify(await context.host.ask(session, signal,
    [{ id: 'q', question: '是否操作？', detail: '重要的操作范围说明' }])) })
  const replies = await context.deliver([message()])
  assert.match(replies[0].text, /重要的操作范围说明/)
  const interaction = context.bridge.pendingFor(requestIdFor(message()))[0]
  await context.deliver([message({ messageId: 'answer', text: `/input ${interaction.id} 继续` })])
  await context.host.sessions.values().next().value.done
  context.host.onTurn = async (_request, session, signal) => ({ text: String(await context.host.waterfall('approval/request',
    { agent: session.agent, toolName: 'test', reason: '范围'.repeat(1000), signal })) })
  const next = await context.deliver([message({ messageId: 'm2' })])
  assert.equal(next[0].text, 'allowed-once')
  assert.equal(context.bridge.pendingFor(requestIdFor(message({ messageId: 'm2' }))).length, 0)
  assert.equal(context.store.interactionsForTask(requestIdFor(message({ messageId: 'm2' }))).length, 0)
})

test('交互过期后回答被拒绝', async t => {
  for (const timing of ['发送前', '发送中', '送达后']) {
    await t.test(`提问${timing}到期`, async t => {
      const clock = t.mock.timers
      clock.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
      const timeoutMs = 30
      const context = setup(t, { interactionTimeoutMs: timeoutMs })
      const value = message()
      const taskId = requestIdFor(value)
      context.host.onTurn = async (_request, session, signal) => ({ text: JSON.stringify(await context.host.ask(session, signal,
        [{ id: 'name', question: '名称？' }])) })

      if (timing === '发送前') {
        const signal = new AbortController().signal
        const prompt = await context.bot.handler(value, signal, { replyAddress: address(value) })
        // 截止时间已到，但写回交互状态的定时器还没执行。
        clock.setTime(Date.now() + timeoutMs)
        assert.equal(await prompt.sending(signal), false)
      } else {
        const replies = await context.deliver([value], {
          send: timing === '发送中' ? () => clock.tick(timeoutMs) : undefined,
        })
        assert.match(replies[0].text, /\/input /)
        if (timing === '送达后') clock.tick(timeoutMs)
      }

      const [interaction] = context.store.interactionsForTask(taskId)
      assert.ok(interaction, '应已生成并保存补充问题')
      assert.equal(context.store.getOutbox(`${taskId}:interaction:${interaction.id}`).state, timing === '发送前' ? 'expired' : 'sent')
      const reply = await context.deliver([message({ messageId: 'late', text: `/input ${interaction.id} Alice` })])
      assert.match(reply[0].text, /失效|过期|完成/)
      clock.tick(0)
      await context.host.sessions.values().next().value.done
      assert.deepEqual(context.host.answers, [])
      assert.equal(context.store.getInteraction(interaction.id).state, 'expired')
      assert.equal(context.bridge.pendingFor(taskId).length, 0)
    })
  }
})

test('插件重启不恢复旧补充问题的回答能力', async t => {
  const context = setup(t, { interactionTimeoutMs: 30_000 })
  const value = message()
  context.host.onTurn = async (_request, session, signal) => ({ text: JSON.stringify(await context.host.ask(session, signal,
    [{ id: 'name', question: '名称？' }])) })
  await context.deliver([value])
  const [interaction] = context.store.interactionsForTask(requestIdFor(value))
  assert.ok(interaction, '应已生成并保存补充问题')
  assert.equal(interaction.state, 'pending')
  assert.ok(interaction.expiresAt > Date.now(), '重启前问题应尚未过期')
  context.restart()
  await context.host.sessions.values().next().value.done
  assert.equal(context.store.getInteraction(interaction.id).state, 'lost')
  const reply = await context.deliver([message({ messageId: 'late', text: `/input ${interaction.id} Alice` })])
  assert.match(reply[0].text, /失效|过期|完成/)
  assert.deepEqual(context.host.answers, [])
  assert.equal(context.store.getInteraction(interaction.id).state, 'lost')
})

test('重启后继续查询原任务，生成结果时自动恢复被动回复，反复扫描也只发送一次', async t => {
  const context = setup(t)
  const latch = deferred()
  context.host.onTurn = async () => { await latch.promise; return { text: '恢复结果' } }
  const value = message()
  const signal = new AbortController().signal
  const session = await context.router.getOrCreate(value, signal)
  await context.gateway.submitTask({ session, message: value, requestId: requestIdFor(value), replyAddress: address(value) }, signal)
  context.restart()
  const output = recovered()
  await context.bot.recoverOnce(output.channel, signal)
  assert.equal(output.sent.length, 0)
  latch.resolve(); await context.host.sessions.get(session.sessionId).done
  await context.bot.recoverOnce(output.channel, signal)
  await context.bot.recoverOnce(output.channel, signal)
  assert.deepEqual(output.sent.map(item => item.text), ['恢复结果'])
  assert.equal(output.sent[0].target.messageId, value.messageId)
  assert.equal(context.host.prompts.length, 1)
})

test('自动恢复循环跟踪稍后完成的任务，重复启动共用循环并能在卸载时退出', async t => {
  const context = setup(t, { recoveryIntervalMs: 10 })
  const latch = deferred()
  context.host.onTurn = async () => { await latch.promise; return { text: '后台完成' } }
  const signal = new AbortController().signal
  const session = await context.router.getOrCreate(message(), signal)
  await context.gateway.submitTask({ session, message: message(), requestId: requestIdFor(message()), replyAddress: address(message()) }, signal)
  const lifetime = new AbortController()
  const output = recovered()
  const running = context.bot.startRecovery(output.channel, lifetime.signal)
  assert.equal(context.bot.startRecovery(output.channel, lifetime.signal), running)
  try {
    assert.equal(output.sent.length, 0)
    latch.resolve()
    await until(() => output.sent.length === 1)
    assert.equal(output.sent[0].text, '后台完成')
  } finally { lifetime.abort(); await running; latch.resolve() }
})

test('超时后后台继续跟踪，用户回答提供的新回复上下文用于最终结果', async t => {
  const context = setup(t)
  context.host.onTurn = async (_request, session, signal) => ({ text: (await context.host.ask(session, signal,
    [{ id: 'value', question: '补充内容？' }])).answers[0].custom })
  await context.deliver([message()])
  const interaction = context.bridge.pendingFor(requestIdFor(message()))[0]
  await context.deliver([message({ messageId: 'fresh-reply', text: `/input ${interaction.id} 后续结果` })])
  await context.host.sessions.values().next().value.done
  const output = recovered()
  await context.bot.recoverOnce(output.channel, new AbortController().signal)
  assert.equal(output.sent.find(item => item.text === '后续结果').target.messageId, 'fresh-reply')
})

test('回复上下文过期后不主动推送，/result 使用新消息取回完整任务结果', async t => {
  const context = setup(t, { replyTtlMs: 1000 })
  const signal = new AbortController().signal
  const value = message()
  const session = await context.router.getOrCreate(value, signal)
  await context.gateway.submitTask({ session, message: value, requestId: requestIdFor(value),
    replyAddress: { ...address(value), receivedAt: Date.now() - 5000 } }, signal)
  await context.host.sessions.get(session.sessionId).done
  const output = recovered()
  await context.bot.recoverOnce(output.channel, signal)
  assert.equal(output.sent.length, 0)
  assert.equal(context.store.getOutbox(requestIdFor(value) + ':result').state, 'expired')
  assert.match((await context.deliver([message({ messageId: 'result', text: '/result' })]))[0].text, /完成/)
  assert.equal(context.host.prompts.length, 1)
})

test('发送结果未知的记录不自动重发，明确 /result 取回不会重复执行任务', async t => {
  const context = setup(t)
  await assert.rejects(context.deliver([message()], { send: async () => { throw new Error('network timeout') } }))
  context.restart()
  const output = recovered()
  await context.bot.recoverOnce(output.channel, new AbortController().signal)
  assert.equal(output.sent.length, 0)
  assert.equal(context.store.getOutbox(requestIdFor(message()) + ':result').state, 'unknown')
  assert.match((await context.deliver([message({ messageId: 'manual', text: '/result' })]))[0].text, /完成/)
  assert.equal(context.host.prompts.length, 1)
})

test('授权撤销后恢复不会读取或发送原私聊任务结果', async t => {
  const context = setup(t)
  const signal = new AbortController().signal
  const session = await context.router.getOrCreate(message(), signal)
  await context.gateway.submitTask({ session, message: message(), requestId: requestIdFor(message()), replyAddress: address(message()) }, signal)
  await context.host.sessions.get(session.sessionId).done
  context.config.allowedUserIds = ['bob']
  context.config.channels = [{ platform: 'qq', accountId: 'app', enabled: false, ownerUserId: 'alice', allowedUserIds: [], allowedGroupIds: [] }]
  context.restart()
  const output = recovered()
  await context.bot.recoverOnce(output.channel, signal)
  assert.equal(output.sent.length, 0)
  assert.match((await context.deliver([message({ messageId: 'result', text: '/result' })]))[0].text, /尚未获准/)
})

test('恢复发送与入站重投竞争时只允许一个发送者取得回复', async t => {
  const context = setup(t)
  const value = message()
  const signal = new AbortController().signal
  const result = await context.bot.handler(value, signal, { routeBusy: false, replyAddress: address(value) })
  assert.equal(typeof result, 'object')
  const sending = deferred(), release = deferred()
  let count = 0
  const recover = context.bot.recoverOnce({ async listen() {}, restore: () => async () => {
    count++; sending.resolve(); await release.promise
  } }, signal)
  await sending.promise
  assert.deepEqual(await context.deliver([value]), [])
  assert.equal(await result.sending(), false)
  release.resolve(); await recover
  assert.equal(count, 1)
})

test('停止命令的发送失败和重投不会停止随后发起的新任务', async t => {
  const context = setup(t)
  const latch = deferred()
  context.host.onTurn = async () => { await latch.promise; return { text: 'done' } }
  t.after(() => latch.resolve())
  const channel = await context.open()
  t.after(() => channel.close())
  const first = channel.publish(message())
  await until(() => context.host.prompts.length === 1)
  const stop = message({ messageId: 'stop', text: '/stop' })
  await assert.rejects(context.deliver([stop], { send: async () => { throw new Error('send unknown') } }))
  await first
  const next = channel.publish(message({ messageId: 'm2' }))
  await until(() => context.host.prompts.length === 2)
  assert.deepEqual(await context.deliver([stop]), [])
  assert.equal(context.host.cancellations.length, 1)
  await channel.publish(message({ messageId: 'new-stop', text: '/stop' }))
  await next
})

test('旧版 SQLite 数据自动迁移，保留原绑定和已发送结果', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-migration-'))
  const path = join(dir, 'state.sqlite')
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE metadata(version INTEGER NOT NULL); INSERT INTO metadata VALUES(1);
    CREATE TABLE bindings(key TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
    CREATE TABLE requests(id TEXT PRIMARY KEY, session_id TEXT NOT NULL, data TEXT NOT NULL);`)
  const session = { sessionId: 'old', route: { workspaceId: 'w1', platform: 'qq', botId: 'app', chatType: 'direct', chatId: 'alice' } }
  const task = { requestId: 'legacy', routeKey: 'key', session, message: message(), phase: 'finished', afterSeq: 0,
    outcome: { task: { workspaceId: 'w1', sessionId: 'old', runId: 'legacy' }, state: 'completed', text: '旧结果' },
    reply: { text: '旧结果', state: 'sent' } }
  db.prepare('INSERT INTO requests VALUES (?, ?, ?)').run('legacy', 'old', JSON.stringify(task))
  db.prepare('INSERT INTO bindings VALUES (?, ?, ?)').run('key', 'old', JSON.stringify({ key: 'key', session, state: 'ready' }))
  db.close()
  const store = new BotStore(path)
  try {
    assert.equal(store.getBinding('key').session.sessionId, 'old')
    assert.equal(store.getOutbox('legacy:result').state, 'sent')
    assert.equal(store.getTask('legacy').outcome.text, '旧结果')
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})
