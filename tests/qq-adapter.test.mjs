import { EventEmitter } from 'node:events'
import test from 'node:test'
import assert from 'node:assert/strict'
import { dispatchEvent } from '@tencent-connect/qqbot-nodejs/protocol'
import { QqAdapter } from '../dist/channels/qq/index.js'
import { runBot } from '../dist/core/bot.js'
import { echo } from '../dist/handlers/echo.js'

// 用官方 SDK 解析原始 QQ 事件，用可控客户端替代网络连接和发送。
class TestClient extends EventEmitter {
  sent = []
  stopped = false

  async start(signal) {
    this.emit('ready')
    if (signal.aborted) return
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    this.stopped = true
  }

  async sendText(target, text) {
    this.sent.push({ target, text })
  }

  async publish(type, raw, target) {
    const event = dispatchEvent(type, raw, 'test-app')
    assert.equal(event.action, 'message')
    const message = { ...event.msg, replyTarget: target }
    await Promise.all(this.listeners('message').map(listener => listener({}, message)))
  }
}

function setup(handler = echo) {
  const client = new TestClient()
  const controller = new AbortController()
  const errors = []
  const log = { info() {}, warn: value => errors.push(value), error: value => errors.push(value) }
  const running = runBot(new QqAdapter('test-app', client, log), handler, controller.signal)
  return { client, controller, errors, running }
}

const direct = {
  id: 'p', author: { user_openid: 'user-a' }, content: '你好',
  timestamp: '2026-01-01T00:00:00Z'
}
const group = {
  id: 'g', author: { member_openid: 'member-b' }, group_openid: 'group-a',
  content: '开会吗', timestamp: direct.timestamp
}

test('QQ 回声模式收到私聊图片时说明读图入口', async () => {
  const { client, controller, running } = setup()
  try {
    await client.publish('C2C_MESSAGE_CREATE', { ...direct, content: '',
      attachments: [{ content_type: 'image/png', url: 'https://gchat.qpic.cn/example' }],
    }, { scope: 'c2c', targetId: 'user-a', msgId: 'p' })
    assert.match(client.sent[0].text, /DSH.*图片|图片.*DSH/)
  } finally { controller.abort(); await running }
})

test('私聊和群 @ 使用原回复对象与原消息 ID，并过滤重复、空正文和机器人消息', async () => {
  const { client, controller, errors, running } = setup()
  try {
    await client.publish('C2C_MESSAGE_CREATE', { ...direct, id: 'empty', content: '' },
      { scope: 'c2c', targetId: 'user-a' })
    await client.publish('GROUP_MESSAGE_CREATE', { ...group, id: 'unmentioned' },
      { scope: 'group', targetId: 'group-a' })
    await client.publish('GROUP_AT_MESSAGE_CREATE',
      { ...group, id: 'other-bot', author: { member_openid: 'bot-b', bot: true } },
      { scope: 'group', targetId: 'group-a' })
    await client.publish('C2C_MESSAGE_CREATE', direct, { scope: 'c2c', targetId: 'user-a', msgId: 'p' })
    await client.publish('C2C_MESSAGE_CREATE', direct, { scope: 'c2c', targetId: 'user-a', msgId: 'p' })
    await client.publish('GROUP_AT_MESSAGE_CREATE', group, { scope: 'group', targetId: 'group-a', msgId: 'g' })
    assert.deepEqual(errors, [])
    assert.deepEqual(client.sent, [
      { target: { scope: 'c2c', targetId: 'user-a', msgId: 'p' }, text: '收到：你好' },
      { target: { scope: 'group', targetId: 'group-a', msgId: 'g' }, text: '收到：开会吗' }
    ])
  } finally {
    controller.abort()
    await running
  }
  assert.equal(client.stopped, true)
  assert.equal(client.listenerCount('message'), 0)
  assert.equal(client.listenerCount('ready'), 0)
  assert.equal(client.listenerCount('error'), 0)
})

test('一条回复失败后仍可处理后续消息，并等待在途处理完成再停止', async () => {
  let release
  const waiting = new Promise(resolve => { release = resolve })
  const { client, controller, errors, running } = setup(async message => {
    if (message.messageId === 'later') {
      await waiting
      return '完成'
    }
    return '收到'
  })
  try {
    const normalSend = client.sendText.bind(client)
    client.sendText = async () => { throw Object.assign(new Error('test failure'), { code: 'TEST_SEND' }) }
    await client.publish('C2C_MESSAGE_CREATE', direct, { scope: 'c2c', targetId: 'user-a', msgId: 'p' })
    assert.deepEqual(errors, ['QQ 消息处理或回复失败：TEST_SEND'])
    client.sendText = normalSend
    await client.publish('C2C_MESSAGE_CREATE', { ...direct, id: 'next' }, { scope: 'c2c', targetId: 'user-a', msgId: 'next' })
    assert.equal(client.sent.length, 1)
    const inFlight = client.publish('C2C_MESSAGE_CREATE', { ...direct, id: 'later' },
      { scope: 'c2c', targetId: 'user-a', msgId: 'later' })
    controller.abort()
    release()
    await inFlight
    await running
    assert.equal(client.sent.length, 1)
  } finally {
    release()
    controller.abort()
    await running
  }
})

test('显式开启身份日志时只记录白名单所需标识，不记录正文', async () => {
  const client = new TestClient()
  const controller = new AbortController()
  const logs = []
  const log = { info: value => logs.push(value), warn() {}, error() {} }
  const running = runBot(new QqAdapter('test-app', client, log, true), echo, controller.signal)
  try {
    await client.publish('C2C_MESSAGE_CREATE', { ...direct, content: 'private text should not be logged' },
      { scope: 'c2c', targetId: 'user-a', msgId: 'p' })
    assert.match(logs.join('\n'), /"senderId":"user-a"/)
    assert.match(logs.join('\n'), /"chatId":"user-a"/)
    assert.doesNotMatch(logs.join('\n'), /private text/)
  } finally { controller.abort(); await running }
})

test('持久化回复地址恢复后保留原 msgId，拒绝其他 Bot 的地址', async () => {
  const client = new TestClient()
  const adapter = new QqAdapter('test-app', client, { info() {}, warn() {}, error() {} })
  const address = { platform: 'qq', botId: 'test-app', chatType: 'group', chatId: 'group-a', messageId: 'original', receivedAt: Date.now() }
  await adapter.restore(address)('恢复结果')
  assert.deepEqual(client.sent, [{ target: { scope: 'group', targetId: 'group-a', msgId: 'original' }, text: '恢复结果' }])
  assert.throws(() => adapter.restore({ ...address, botId: 'another-app' }), error => error.code === 'REPLY_MISMATCH')
})
