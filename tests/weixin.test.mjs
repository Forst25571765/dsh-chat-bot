import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { WeixinAdapter, WeixinLocalStore, IlinkApi, loginWeixin, renderTerminalQr, resolveWeixinToken, defaultWeixinStoreDir } from 'dsh-chat-bot/weixin'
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

// ---- 以下为 iLink 协议层、本机存储与扫码登录的离线测试，不访问网络 ----

const digest = value => createHash('sha256').update(value).digest('hex')
const credentials = { botId: 'bot@im.bot', baseURL: 'https://ilink.example.invalid', botToken: 'secret-bot-token', ownerUserId: 'owner@im.wechat', savedAt: 1 }
const json = (body, status = 200) => new Response(JSON.stringify(body), { status })
function fakeFetch(...responses) {
  const calls = []
  const handler = async (url, init) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined })
    const next = responses.shift()
    if (!next) throw new Error('unexpected request')
    return typeof next === 'function' ? next(url, init) : next
  }
  handler.calls = calls
  return handler
}
const signal = () => new AbortController().signal

test('微信本机存储按账号隔离凭据与游标，文件为私有权限，损坏文件被拒绝', t => {
  const directory = mkdtempSync(join(tmpdir(), 'weixin-store-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const store = new WeixinLocalStore(join(directory, 'weixin'))
  assert.equal(store.loadCredentials('bot@im.bot'), undefined)
  assert.equal(store.loadDefaultCredentials(), undefined)
  assert.equal(store.loadCursor('bot@im.bot'), '')
  store.saveCredentials(credentials)
  assert.deepEqual(store.loadCredentials('bot@im.bot'), credentials)
  assert.deepEqual(store.loadDefaultCredentials(), credentials)
  store.saveCursor('bot@im.bot', 'cursor-a')
  store.saveCursor('other@im.bot', 'cursor-b')
  assert.equal(store.loadCursor('bot@im.bot'), 'cursor-a')
  assert.equal(store.loadCursor('other@im.bot'), 'cursor-b')
  if (process.platform !== 'win32') {
    for (const file of [`account-${digest('bot@im.bot')}.json`, `cursor-${digest('bot@im.bot')}.json`, 'default.json']) {
      assert.equal(statSync(join(directory, 'weixin', file)).mode & 0o777, 0o600, file)
    }
  }
  assert.throws(() => store.saveCredentials({ ...credentials, botToken: ' ' }), { code: 'WEIXIN_CREDENTIALS' })
  writeFileSync(join(directory, 'weixin', `account-${digest('bot@im.bot')}.json`), '{broken')
  assert.throws(() => store.loadCredentials('bot@im.bot'), { code: 'WEIXIN_CREDENTIALS' })
  writeFileSync(join(directory, 'weixin', `cursor-${digest('bot@im.bot')}.json`), JSON.stringify({ botId: 'wrong', cursor: 'x' }))
  assert.throws(() => store.loadCursor('bot@im.bot'), { code: 'WEIXIN_CURSOR' })
})

test('微信令牌依次查找本地凭据与环境变量，缺失时报错且不泄露令牌', t => {
  const directory = mkdtempSync(join(tmpdir(), 'weixin-token-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const store = new WeixinLocalStore(directory)
  store.saveCredentials(credentials)
  store.saveCredentials({ ...credentials, botId: 'ref-name', botToken: 'token-by-ref' })
  const env = { WX_TOKEN: 'env-token' }
  assert.equal(resolveWeixinToken({ botId: 'bot@im.bot', tokenRef: 'ref-name' }, store, env), 'token-by-ref')
  assert.equal(resolveWeixinToken({ botId: 'bot@im.bot', tokenRef: 'missing-ref' }, store, env), 'secret-bot-token')
  assert.equal(resolveWeixinToken({ botId: 'unknown', tokenRef: 'WX_TOKEN' }, store, env), 'env-token')
  assert.throws(() => resolveWeixinToken({ botId: 'unknown', tokenRef: 'NONE' }, store, env),
    error => error.code === 'WEIXIN_TOKEN' && !/secret|env-token|token-by-ref/.test(error.message))
  assert.match(defaultWeixinStoreDir({ DSH_HOME: '/tmp/dsh-home' }), /dsh-home[\\/]plugins[\\/]dsh-chat-bot[\\/]weixin$/)
  assert.throws(() => defaultWeixinStoreDir({ CHAT_BOT_DATA_DIR: 'relative/path' }), { code: 'CONFIG' })
})

test('iLink 扫码接口解析二维码与四种状态，确认时要求完整凭据', async () => {
  const fetch = fakeFetch(
    json({ ret: 0, qrcode: 'ticket-1', qrcode_img_content: 'https://liteapp.example/qr' }),
    json({ status: 'wait' }), json({ status: 'scaned' }), json({ status: 'expired' }),
    json({ status: 'confirmed', bot_token: 'tok', ilink_bot_id: 'id@im.bot', baseurl: 'https://base.example/', ilink_user_id: 'u@im.wechat' }),
    json({ status: 'confirmed', bot_token: 'tok' }), json({ status: 'weird' }))
  const api = new IlinkApi({ baseURL: 'https://ilink.example.invalid/', fetch })
  assert.deepEqual(await api.getBotQrCode(signal()), { qrcode: 'ticket-1', qrcodeUrl: 'https://liteapp.example/qr' })
  assert.equal(fetch.calls[0].url, 'https://ilink.example.invalid/ilink/bot/get_bot_qrcode?bot_type=3')
  assert.equal(fetch.calls[0].method, 'GET')
  assert.equal((await api.getQrCodeStatus('ticket-1', signal())).status, 'wait')
  assert.equal(fetch.calls[1].url, 'https://ilink.example.invalid/ilink/bot/get_qrcode_status?qrcode=ticket-1')
  assert.equal((await api.getQrCodeStatus('t', signal())).status, 'scaned')
  assert.equal((await api.getQrCodeStatus('t', signal())).status, 'expired')
  assert.deepEqual(await api.getQrCodeStatus('t', signal()), { status: 'confirmed', botToken: 'tok', botId: 'id@im.bot',
    baseURL: 'https://base.example', userId: 'u@im.wechat' })
  await assert.rejects(api.getQrCodeStatus('t', signal()), { code: 'WEIXIN_API_ERROR' })
  await assert.rejects(api.getQrCodeStatus('t', signal()), { code: 'WEIXIN_API_ERROR' })
  assert.throws(() => new IlinkApi({ baseURL: 'ftp://example.invalid' }), { code: 'WEIXIN_CONFIG' })
  assert.throws(() => new IlinkApi({ baseURL: 'https://user:pass@example.invalid' }), { code: 'WEIXIN_CONFIG' })
})

test('getUpdates 携带鉴权头与游标，只收用户文字，空游标时沿用旧游标', async () => {
  const fetch = fakeFetch(
    json({ ret: 0, get_updates_buf: 'next-cursor', longpolling_timeout_ms: 30000, msgs: [
      { message_type: 1, from_user_id: 'alice@im.wechat', message_id: 7, context_token: 'ctx-1', create_time_ms: 1_700_000_000_000,
        item_list: [{ type: 1, text_item: { text: '第一行' } }, { type: 2 }, { type: 1, text_item: { text: '第二行' } }] },
      { message_type: 2, from_user_id: 'bot', message_id: 8, context_token: 'ctx-2', item_list: [{ type: 1, text_item: { text: 'bot 自己的消息' } }] },
      { message_type: 1, from_user_id: 'alice@im.wechat', message_id: 9, context_token: 'ctx-3', item_list: [{ type: 2 }] },
      { message_type: 1, from_user_id: 'alice@im.wechat', context_token: 'ctx-4', item_list: [{ type: 1, text_item: { text: '没有消息 ID' } }] },
    ] }),
    json({ ret: 0, msgs: [] }))
  const api = new IlinkApi({ baseURL: 'https://ilink.example.invalid', token: 'secret-bot-token', fetch })
  const first = await api.getUpdates('old-cursor', signal())
  assert.deepEqual(first, { nextCursor: 'next-cursor', longpollTimeoutMs: 30000, messages: [
    { senderId: 'alice@im.wechat', contextToken: 'ctx-1', messageId: '7', text: '第一行\n第二行', receivedAt: 1_700_000_000_000 }] })
  const [call] = fetch.calls
  assert.equal(call.method, 'POST')
  assert.equal(call.url, 'https://ilink.example.invalid/ilink/bot/getupdates')
  assert.equal(call.body.get_updates_buf, 'old-cursor')
  assert.equal(call.headers.Authorization, 'Bearer secret-bot-token')
  assert.equal(call.headers.AuthorizationType, 'ilink_bot_token')
  assert.equal(call.headers['iLink-App-Id'], 'bot')
  assert.match(call.headers['iLink-App-ClientVersion'], /^\d+$/)
  const uin = Buffer.from(call.headers['X-WECHAT-UIN'], 'base64').toString()
  assert.ok(/^\d+$/.test(uin) && Number(uin) <= 0xffffffff)
  assert.equal((await api.getUpdates('keep-me', signal())).nextCursor, 'keep-me')
})

test('getUpdates 本地长轮询超时视为没有新消息，调用方取消才抛出', async () => {
  const hang = (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }))
  const api = new IlinkApi({ fetch: fakeFetch(hang), longPollTimeoutMs: 20 })
  assert.deepEqual(await api.getUpdates('cursor', signal()), { messages: [], nextCursor: 'cursor' })
  const controller = new AbortController()
  const cancelled = new IlinkApi({ fetch: fakeFetch(hang), longPollTimeoutMs: 5000 }).getUpdates('cursor', controller.signal)
  controller.abort()
  await assert.rejects(cancelled)
})

test('sendMessage、getConfig、sendTyping 使用 iLink 约定的请求体，并严格校验业务码', async () => {
  const fetch = fakeFetch(json({ ret: 0 }), json({}), json({ ret: 0, typing_ticket: 'ticket' }), json({ ret: 0 }),
    json({ ret: 1 }), json({ errcode: -14 }), json({ ret: -14 }), json({}, 500), new Response('not json', { status: 200 }))
  const api = new IlinkApi({ baseURL: 'https://ilink.example.invalid', token: 'secret-bot-token', fetch })
  await api.sendMessage({ toUserId: 'alice@im.wechat', text: '你好', contextToken: 'ctx-1', clientId: 'client-1' }, signal())
  assert.deepEqual(fetch.calls[0].body, { msg: { from_user_id: '', to_user_id: 'alice@im.wechat', client_id: 'client-1', message_type: 2,
    message_state: 2, context_token: 'ctx-1', item_list: [{ type: 1, text_item: { text: '你好' } }] }, base_info: { channel_version: '2.4.6' } })
  await api.sendMessage({ toUserId: 'alice@im.wechat', text: '无业务码也算成功', contextToken: 'ctx-1' }, signal())
  assert.match(fetch.calls[1].body.msg.client_id, /^[0-9a-f]{16}$/)
  assert.deepEqual(await api.getConfig('alice@im.wechat', 'ctx-1', signal()), { typingTicket: 'ticket' })
  assert.deepEqual(fetch.calls[2].body, { ilink_user_id: 'alice@im.wechat', context_token: 'ctx-1', base_info: { channel_version: '2.4.6' } })
  await api.sendTyping('alice@im.wechat', 'ticket', 1, signal())
  assert.deepEqual(fetch.calls[3].body, { ilink_user_id: 'alice@im.wechat', to_user_id: 'alice@im.wechat', typing_ticket: 'ticket', status: 1,
    base_info: { channel_version: '2.4.6' } })
  const send = () => api.sendMessage({ toUserId: 'a', text: 'x', contextToken: 'c' }, signal())
  await assert.rejects(send(), { code: 'WEIXIN_API_ERROR' })
  await assert.rejects(send(), { code: 'WEIXIN_SESSION_EXPIRED' })
  await assert.rejects(send(), { code: 'WEIXIN_SESSION_EXPIRED' })
  await assert.rejects(send(), { code: 'WEIXIN_HTTP' })
  await assert.rejects(send(), { code: 'WEIXIN_API_ERROR' })
})

test('协议调试日志只含接口名、状态码、字段名和错误码，不含令牌、正文与游标', async () => {
  const logs = []
  const fetch = fakeFetch(json({ ret: 0, get_updates_buf: 'private-cursor', msgs: [
    { message_type: 1, from_user_id: 'alice', message_id: 1, context_token: 'private-context', item_list: [{ type: 1, text_item: { text: '私密正文' } }] }] }),
  json({ ret: 0, typing_ticket: 'private-ticket' }))
  const api = new IlinkApi({ token: 'private-bot-token', fetch, debugProtocol: true, log: { info: value => logs.push(value), warn() {} } })
  await api.getUpdates('private-cursor', signal())
  await api.getConfig('alice', 'private-context', signal())
  const output = logs.join('\n')
  assert.match(output, /getupdates/)
  assert.match(output, /"messageCount":1/)
  assert.match(output, /typing_ticket/)
  assert.doesNotMatch(output, /private-|私密正文|Bearer/)
})

test('扫码登录：等待、已扫码、确认后保存凭据，日志不含令牌', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'weixin-login-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const fetch = fakeFetch(
    json({ qrcode: 'ticket', qrcode_img_content: 'https://liteapp.example/qr' }),
    json({ status: 'wait' }), json({ status: 'scaned' }), json({ status: 'scaned' }),
    json({ status: 'confirmed', bot_token: 'secret-bot-token', ilink_bot_id: 'bot@im.bot', ilink_user_id: 'owner@im.wechat' }))
  const logs = []
  const store = new WeixinLocalStore(directory)
  const rendered = []
  const result = await loginWeixin({ api: new IlinkApi({ baseURL: 'https://ilink.example.invalid', fetch }), store, signal: signal(),
    log: { info: value => logs.push(value), warn: value => logs.push(value) }, renderQr: content => { rendered.push(content); return '[二维码]' },
    sleep: async () => {}, now: () => 42 })
  assert.deepEqual(result, { botId: 'bot@im.bot', baseURL: 'https://ilink.example.invalid', botToken: 'secret-bot-token', ownerUserId: 'owner@im.wechat', savedAt: 42 })
  assert.deepEqual(store.loadDefaultCredentials(), result)
  assert.deepEqual(rendered, ['https://liteapp.example/qr'])
  assert.equal(logs.filter(value => /已扫码/.test(value)).length, 1)
  assert.doesNotMatch(logs.join('\n'), /secret-bot-token/)
})

test('扫码登录：二维码过期后换新，超过次数失败，取消时立即退出', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'weixin-login-expire-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const store = new WeixinLocalStore(directory)
  const qr = id => json({ qrcode: id, qrcode_img_content: 'https://liteapp.example/' + id })
  const refreshed = fakeFetch(qr('one'), json({ status: 'expired' }), qr('two'),
    json({ status: 'confirmed', bot_token: 'tok', ilink_bot_id: 'bot@im.bot' }))
  const options = { store, signal: signal(), renderQr: () => '', sleep: async () => {} }
  const login = await loginWeixin({ ...options, api: new IlinkApi({ baseURL: 'https://ilink.example.invalid', fetch: refreshed }) })
  assert.equal(login.botId, 'bot@im.bot')
  assert.equal(login.ownerUserId, undefined)
  assert.deepEqual(refreshed.calls.filter(call => call.url.includes('get_bot_qrcode')).length, 2)
  const always = fakeFetch(qr('a'), json({ status: 'expired' }), qr('b'), json({ status: 'expired' }))
  await assert.rejects(loginWeixin({ ...options, maxRefreshes: 1, api: new IlinkApi({ fetch: always }) }), { code: 'WEIXIN_LOGIN_EXPIRED' })
  const controller = new AbortController()
  const waiting = fakeFetch(qr('c'), json({ status: 'wait' }))
  await assert.rejects(loginWeixin({ ...options, signal: controller.signal, api: new IlinkApi({ fetch: waiting }),
    sleep: async () => { controller.abort() } }), { name: 'AbortError' })
})

test('终端二维码渲染可在 Node 24 的 ESM 环境中使用', () => {
  const output = renderTerminalQr('https://liteapp.example/qr')
  assert.equal(typeof output, 'string')
  assert.ok(output.split('\n').length > 5)
  assert.match(output, /[▀▄█]/u)
})
