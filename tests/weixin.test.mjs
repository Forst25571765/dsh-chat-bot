import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { WeixinAdapter } from 'dsh-chat-bot/weixin'
import { BotStore } from '../dist/storage/bot-store.js'
import { runBot } from '../dist/core/bot.js'
import { deferred } from './support/controlled-host.mjs'
import { until } from './support/bot-runtime.mjs'

class Client {
  sent = []
  ready = deferred()
  async listen(receive, signal, ready) {
    this.receive = receive
    ready?.(); this.ready.resolve()
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
  }
  async sendText(target, text, signal) { signal.throwIfAborted(); this.sent.push({ target, text }) }
  emit(overrides = {}) {
    return this.receive({ senderId: 'alice', messageId: 'm1', text: 'hello', replyTarget: { userId: 'alice', contextToken: 'private-context-token' }, ...overrides })
  }
}
const config = { botId: 'wx', baseURL: 'https://example.invalid', tokenRef: 'WX_TOKEN' }

test('微信适配器隔离协议上下文，过滤错误目标，并在模型等待时继续接收控制消息', async () => {
  const client = new Client()
  const channel = new WeixinAdapter(config, client)
  assert.equal(channel.restore, undefined)
  const controller = new AbortController()
  const long = deferred()
  const received = []
  const running = runBot(channel, async message => {
    received.push(message)
    if (message.text === 'long') await long.promise
    return message.text === '/status' ? 'running' : 'answer'
  }, controller.signal)
  await client.ready.promise
  await client.emit({ text: 'long' })
  await until(() => received.length === 1)
  await client.emit({ text: '/status', messageId: 'status' })
  await until(() => client.sent.length === 1)
  assert.equal(client.sent[0].text, 'running')
  assert.doesNotMatch(JSON.stringify(received), /private-context-token/)
  await client.emit({ senderId: 'bob', messageId: 'forged' })
  await client.emit({ text: '   ', messageId: 'empty' })
  assert.equal(received.length, 2)
  long.resolve()
  await until(() => client.sent.length === 2)
  controller.abort(); await running
  assert.equal(client.sent[1].target.contextToken, 'private-context-token')
})

test('微信回复上下文可持久化并重启恢复，拒绝跨账号、跨聊天和过期引用', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'weixin-context-'))
  const filename = join(directory, 'state.sqlite')
  let store = new BotStore(filename)
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  const client = new Client()
  const adapter = new WeixinAdapter(config, client, { contexts: store, recoveryTtlMs: 10_000 })
  const controller = new AbortController()
  let address
  const listening = adapter.listen(async delivery => { address = delivery.replyAddress }, controller.signal)
  await client.ready.promise
  await client.emit()
  await until(() => address)
  controller.abort(); await listening; store.close()
  store = new BotStore(filename)
  const next = new Client()
  const restored = new WeixinAdapter(config, next, { contexts: store, recoveryTtlMs: 10_000 })
  const stop = new AbortController()
  const running = restored.listen(async () => {}, stop.signal)
  await next.ready.promise
  await restored.restore(address)('restored answer')
  assert.equal(next.sent[0].target.contextToken, 'private-context-token')
  await assert.rejects(restored.restore({ ...address, botId: 'other' })('bad'))
  await assert.rejects(restored.restore({ ...address, chatId: 'bob' })('bad'))
  assert.equal(next.sent.length, 1)
  let expired
  const expiredAdapter = new WeixinAdapter(config, next, { contexts: store, recoveryTtlMs: 100 })
  const stopExpired = new AbortController()
  const expiredListening = expiredAdapter.listen(async delivery => { expired = delivery.replyAddress }, stopExpired.signal)
  await next.emit({ messageId: 'old', receivedAt: Date.now() - 1000 })
  await until(() => expired)
  await assert.rejects(expiredAdapter.restore(expired)('expired'), /过期/)
  stopExpired.abort(); await expiredListening
  stop.abort(); await running
})

test('微信启用恢复需要明确协议校验或本地预算，客户端拒绝时不发送', async () => {
  const contexts = new Map()
  const repository = { putReplyContext: value => contexts.set(value.id, value), getReplyContext: id => contexts.get(id) }
  const client = new Client()
  assert.equal(new WeixinAdapter(config, client, { contexts: repository }).restore, undefined)
  client.canReply = () => false
  const adapter = new WeixinAdapter(config, client, { contexts: repository })
  const controller = new AbortController()
  let address
  const listening = adapter.listen(async delivery => { address = delivery.replyAddress }, controller.signal)
  await client.ready.promise; await client.emit(); await until(() => address)
  await assert.rejects(adapter.restore(address)('denied'), /拒绝/)
  assert.equal(client.sent.length, 0)
  controller.abort(); await listening
})

test('微信可转交仅带托管附件的事件，附件只保留公开 ID', async () => {
  const client = new Client()
  const channel = new WeixinAdapter(config, client)
  const controller = new AbortController()
  const messages = []
  const running = runBot(channel, async message => { messages.push(message); return 'attachment received' }, controller.signal)
  try {
    await client.ready.promise
    await client.emit({ text: '', attachments: [{ id: 'file-managed', privateDownloadURL: 'private-signed-file-url' }] })
    await until(() => client.sent.length === 1)
    assert.equal(messages[0].text, '')
    assert.deepEqual(messages[0].attachments, [{ id: 'file-managed' }])
    assert.doesNotMatch(JSON.stringify(messages), /private-signed-file-url/)
  } finally { controller.abort(); await running }
})
