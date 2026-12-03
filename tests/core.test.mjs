import test from 'node:test'
import assert from 'node:assert/strict'
import { runBot } from '../dist/core/bot.js'
import { echo } from '../dist/handlers/echo.js'
import { readQqConfig } from '../dist/host/runtime.js'

function delivery(overrides, replies) {
  const message = {
    platform: 'example', botId: 'bot1', chatType: 'direct', chatId: 'a',
    senderId: 'alice', messageId: '1', text: '你好', ...overrides
  }
  return { message, reply: async text => { replies.push([message.chatId, text]) } }
}

test('其他渠道和自定义处理器可复用核心，同一消息并发重投只回复一次', async () => {
  const replies = []
  const first = delivery({}, replies)
  const next = delivery({ chatId: 'b' }, replies)
  const channel = { async listen(accept) {
    await Promise.all([accept(first), accept(first), accept(next)])
    await accept(first)
  } }
  await runBot(channel, msg => '自定义 ' + msg.text, new AbortController().signal)
  assert.deepEqual(replies.sort(), [['a', '自定义 你好'], ['b', '自定义 你好']])
})

test('取消运行时，尚未生成的回复不会发送', async () => {
  const replies = []
  const control = new AbortController()
  const channel = { listen: accept => accept(delivery({}, replies)) }
  await runBot(channel, async () => {
    control.abort()
    return '太晚了'
  }, control.signal)
  assert.deepEqual(replies, [])
})

test('默认回复与凭据配置', () => {
  assert.equal(echo(delivery({}, []).message), '收到：你好')
  assert.equal(readQqConfig({}), undefined)
  assert.throws(() => readQqConfig({ QQ_BOT_APP_ID: 'id' }), /QQ_BOT_APP_SECRET/)
  assert.deepEqual(readQqConfig({ QQ_BOT_APP_ID: ' id ', QQ_BOT_APP_SECRET: 'test' }),
    { appId: 'id', appSecret: 'test' })
})

test('写入发送状态期间取消，不再尝试发送，并保留不确定状态', async () => {
  const replies = []
  const control = new AbortController()
  let uncertain = false
  const channel = { listen: accept => accept(delivery({}, replies)) }
  await runBot(channel, () => ({
    text: '不应发送', sending: () => control.abort(),
    sent: () => assert.fail('没有实际发送'), uncertain: () => { uncertain = true },
  }), control.signal)
  assert.deepEqual(replies, [])
  assert.equal(uncertain, true)
})
