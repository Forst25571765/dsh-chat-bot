import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { ClawBotWeixinClient, IlinkApi, WeixinAdapter, weixinReplyPolicy } from 'dsh-chat-bot/weixin'
import { setupBot, until } from './support/bot-runtime.mjs'

const firstId = '18446744073709551614'
const secondId = '18446744073709551615'
const quoted = text => ({ message_item: { type: 1, text_item: { text } } })

// 只替换 iLink HTTP 传输。使用真实的协议解析、轮询、回复适配器和 SQLite。
async function connect(t, { directory, host, restore = true } = {}) {
  const config = { botId: 'wx-app', baseURL: 'https://ilink.example.invalid', tokenRef: 'local' }
  const inbox = new EventEmitter()
  const sent = []
  let sequence = 0
  let receipt
  const api = new IlinkApi({ baseURL: config.baseURL, token: 'local', async fetch(url, init) {
    switch (new URL(url).pathname) {
      case '/ilink/bot/getupdates': {
        const [msg] = await once(inbox, 'message', { signal: init.signal })
        return Response.json({ ret: 0, msgs: [msg], get_updates_buf: String(sequence) })
      }
      case '/ilink/bot/sendmessage':
        sent.push(JSON.parse(init.body).msg)
        return Response.json(receipt)
      case '/ilink/bot/getconfig':
      case '/ilink/bot/sendtyping':
        return Response.json({ ret: 0 })
      default: assert.fail('未预期的 iLink 请求')
    }
  } })
  const client = new ClawBotWeixinClient({ botId: config.botId, api, readyDelayMs: 1, typingDelayMs: 60_000 })
  const ctx = await setupBot(t, { directory, host, onlyWeixin: true, config: { workspaceIds: ['w2'], recoveryIntervalMs: 30_000 },
    weixinAdapter: store => new WeixinAdapter(config, client, restore ? { contexts: store } : {}) })
  ctx.host.onTurn = async request => {
    const input = request.content.at(-1).text
    if (input === '短问题') return { text: '**简短回答**。' }
    return { text: '分析背景。'.repeat(185) + '\n\n结论：需要更新配置。\n\n依据：' + input + ' 项目日志显示 3 次重试。\n\n建议：更新后重试。' }
  }
  const send = async (text, { serverId, ref, top, sender = 'alice', ret = 0 } = {}) => {
    const n = ++sequence
    const token = 'test-' + n
    const before = sent.length
    receipt = { ret, message_id: serverId }
    await until(() => inbox.listenerCount('message') > 0)
    inbox.emit('message', { message_type: 1, from_user_id: sender, message_id: randomUUID(), context_token: token,
      create_time_ms: Date.now(), item_list: [{ type: 1, text_item: { text }, ref_msg: ref }], ref_msg: top })
    await until(() => sent.length > before)
    const msg = sent.at(-1)
    assert.equal(sent.length, before + 1)
    assert.equal(msg.to_user_id, sender)
    assert.equal(msg.context_token, token)
    const reply = msg.item_list[0].text_item.text
    return { text: reply, code: /【摘要 ([A-F0-9]{10})】/u.exec(reply)?.[1], clientId: msg.client_id }
  }
  return { ...ctx, send }
}

function detail(reply, label = '甲') {
  assert.match(reply.text, /^详细摘要\n/)
  assert.ok(reply.text.includes(label + ' 项目日志显示 3 次重试。'), reply.text)
}

function denied(reply) {
  assert.doesNotMatch(reply.text, /详细摘要|项目日志/)
  assert.match(reply.text, /原工作区|权限|未获准/)
}

test('微信按服务端 ID 区分相同摘要，兼容相邻 uint64、字符串和旧版引用', async t => {
  const { send, host } = await connect(t)
  const a = await send('甲', { serverId: JSON.rawJSON(firstId) })
  const b = await send('乙', { serverId: JSON.rawJSON(secondId) })
  assert.ok(a.code && b.code && a.code !== b.code)
  assert.equal(a.text.replaceAll(a.code, ''), b.text.replaceAll(b.code, ''))
  detail(await send('展开', { ref: { svr_id: firstId }, serverId: 'detail-id' }))
  detail(await send('展开', { ref: { svr_id: JSON.rawJSON(secondId) } }), '乙')
  detail(await send('展开', { top: { message_item: { type: 1, msg_id: JSON.rawJSON(firstId) } } }))
  assert.match((await send('展开', { ref: { svr_id: 'detail-id' } })).text, /已是详细摘要/)
  denied(await send('展开', { ref: { svr_id: firstId, title: b.text } }))
  assert.equal(host.prompts.length, 2)
})

test('微信缺少回执 ID 时按引用正文、标题或手输编号定位，不猜测最新任务', async t => {
  const { send, host } = await connect(t)
  const a = await send('甲')
  await send('乙')
  assert.ok(a.code)
  detail(await send('展开', { ref: quoted(a.text) }))
  detail(await send('展开', { ref: { svr_id: firstId, title: a.text.split('\n')[0] } }))
  detail(await send('展开 ' + a.code.toLowerCase()))
  denied(await send('展开'))
  denied(await send('展开', { ref: { title: a.text.slice(0, 7) } }))
  denied(await send('展开', { ref: { svr_id: a.clientId } }))
  denied(await send('展开', { ref: { svr_id: firstId } }))
  assert.equal(host.prompts.length, 2)
})

test('微信普通用户可展开自己的 /result，重启后仍校验身份和 task.read', async t => {
  const first = await connect(t)
  const bob = { sender: 'bob' }
  const original = await first.send('甲', { ...bob, serverId: firstId })
  const result = await first.send('/result', { ...bob, serverId: secondId })
  assert.match(result.text, /^任务 /)
  assert.ok(result.code)
  detail(await first.send('展开', { ...bob, ref: quoted(result.text) }))
  await first.shutdown()
  const { send, policies, host, shutdown } = await connect(t, first)
  detail(await send('展开', { ...bob, ref: { svr_id: secondId } }))
  detail(await send('展开 ' + original.code, bob))
  denied(await send('展开', { ref: { svr_id: firstId } }))
  denied(await send('展开 ' + result.code))
  policies.find(policy => policy.platform === 'weixin').permissions = ['chat.submit']
  denied(await send('展开 ' + original.code, bob))
  assert.equal(host.prompts.length, 1)
  await shutdown()
})

test('微信切换工作区后拒绝原摘要，切回后可用', async t => {
  const { send, host } = await connect(t)
  await host.create({ workspaceId: 'w2', sessionId: 'external' })
  const a = await send('甲', { serverId: firstId })
  assert.match((await send('/ws use w2')).text, /已切换/)
  denied(await send('展开', { ref: { svr_id: firstId } }))
  denied(await send('展开 ' + a.code))
  await send('/ws use w1')
  detail(await send('展开 ' + a.code))
  assert.equal(host.prompts.length, 1)
})

test('微信即时回复保留服务端 ID，重用的 ID 不再单独用于定位', async t => {
  const { send, host } = await connect(t, { restore: false })
  const a = await send('甲', { serverId: firstId })
  detail(await send('展开', { ref: { svr_id: firstId } }))
  const b = await send('乙', { serverId: firstId })
  denied(await send('展开', { ref: { svr_id: firstId } }))
  detail(await send('展开 ' + a.code))
  detail(await send('展开 ' + b.code), '乙')
  assert.equal(host.prompts.length, 2)
})

test('微信发送失败时服务端 ID 和编号均不能取回详情', async t => {
  const { send, host } = await connect(t)
  const a = await send('甲', { serverId: firstId, ret: 14 })
  assert.ok(a.code)
  denied(await send('展开', { ref: { svr_id: firstId } }))
  denied(await send('展开 ' + a.code))
  assert.equal(host.prompts.length, 1)
})

test('微信短回答、代码及普通引用追问不触发展开', async t => {
  const { send, host } = await connect(t)
  const a = await send('短问题')
  assert.equal(a.text, '简短回答。')
  await send('展开讲讲', { ref: quoted(a.text) })
  assert.equal(host.prompts.length, 2)
  assert.match(host.prompts.at(-1).content.at(-1).text, /简短回答。[\s\S]*展开讲讲/)
  const policy = weixinReplyPolicy()
  assert.equal(policy.reader('group'), undefined)
  const code = 'console.log("hello")\n'.repeat(60)
  assert.deepEqual(policy.reader('direct').read(code, '请逐字返回原文', 's1'), { text: code })
})
