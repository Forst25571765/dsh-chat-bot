import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createCipheriv, createHash } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { WeixinAdapter, WeixinLocalStore, IlinkApi, loginWeixin, renderTerminalQr, resolveWeixinToken, defaultWeixinStoreDir,
  ClawBotWeixinClient, weixinReplyPolicy, WEIXIN_MAX_REPLY_CHARS,
  extractInboundMessage, parseAesKey, downloadWeixinMedia } from 'dsh-chat-bot/weixin'
import { createBot, startDshBot } from 'dsh-chat-bot/runtime'
import { LocalFileStore } from '../dist/storage/file-store.js'
import { readDeployment } from '../dist/runtime/config.js'
import { BotError } from '../dist/core/errors.js'
import { DshHostGateway } from '../dist/host/dsh-host-gateway.js'
import { HostInteractions } from '../dist/host/interactions.js'
import { HostAccess } from '../dist/host/access.js'
import { requestIdFor } from '../dist/core/session-router.js'
import { BotStore } from '../dist/storage/bot-store.js'
import { runBot } from '../dist/core/bot.js'
import { ControlledHost, deferred } from './support/controlled-host.mjs'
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

test('微信令牌依次查找环境变量与本地凭据（环境变量优先覆盖），缺失时报错且不泄露令牌', t => {
  const directory = mkdtempSync(join(tmpdir(), 'weixin-token-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const store = new WeixinLocalStore(directory)
  store.saveCredentials(credentials)
  store.saveCredentials({ ...credentials, botId: 'ref-name', botToken: 'token-by-ref' })
  const env = { WX_TOKEN: 'env-token' }
  assert.equal(resolveWeixinToken({ botId: 'bot@im.bot', tokenRef: 'WX_TOKEN' }, store, env), 'env-token')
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
  assert.deepEqual(first, { nextCursor: 'next-cursor', messages: [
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

test('getUpdates 无损解析相邻的 64 位消息 ID，保留字符串 ID 和原始正文', async () => {
  // 直接构造 HTTP 正文，避免测试数据在 JSON.stringify 之前就丢失精度。
  const ids = [
    '"message_id":9007199254740992',
    '"message_id":9007199254740993',
    '"message_id":18446744073709551615',
    '"message_id":"0009007199254740993"',
    '"msg_id":9007199254740995',
    '"seq":9007199254740997',
    '"client_id":9007199254740999',
  ]
  const text = '原文 {"message_id":9007199254740993}'
  const rows = ids.map(id => `{${id},"message_type":1,"from_user_id":"alice","context_token":"ctx",
    "item_list":[{"type":1,"text_item":{"text":${JSON.stringify(text)}}}]}`)
  const fetch = fakeFetch(new Response(`{"ret":0,"msgs":[${rows.join(',')}]}`))
  const { messages } = await new IlinkApi({ fetch }).getUpdates('', signal())
  assert.deepEqual(messages.map(message => message.messageId), [
    '9007199254740992', '9007199254740993', '18446744073709551615', '0009007199254740993',
    '9007199254740995', '9007199254740997', '9007199254740999',
  ])
  assert.ok(messages.every(message => message.text === text))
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

// ---- 以下为 ClawBot 客户端、排版策略、新鲜 token 兜底与输入态的离线测试 ----

test('微信回复策略在私聊回答中将 Markdown 转为纯文本并限制长度，命令提示保留原文', () => {
  const policy = weixinReplyPolicy()
  const formatted = policy.format('## 结论\n\n**加粗**内容\n\n| 项 | 值 |\n| --- | --- |\n| 状态 | 正常 |', 's1', { kind: 'answer', chatType: 'direct' })
  assert.doesNotMatch(formatted, /##|\*\*|\|/)
  assert.match(formatted, /结论/)
  assert.match(formatted, /加粗内容/)
  assert.match(formatted, /项：状态\n值：正常/)
  const longText = '字'.repeat(WEIXIN_MAX_REPLY_CHARS + 50)
  const truncated = policy.format(longText, 'sess-xyz', { kind: 'answer', chatType: 'direct' })
  assert.match(truncated, /结果较长.*sess-xyz/)
  assert.ok([...truncated].length < WEIXIN_MAX_REPLY_CHARS)
  assert.equal(policy.format('**保留原样**', 's1', { kind: 'command', chatType: 'direct' }), '**保留原样**')
})

test('ClawBot 客户端加载游标、不阻塞长任务并发控制消息、异常退避重连，遇到 -14 停止', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'weixin-client-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const store = new WeixinLocalStore(directory)
  store.saveCursor('bot@im.bot', 'cursor-0')
  const sent = []
  let pollCount = 0
  let readyCount = 0
  const releaseSlow = deferred()
  const secondPoll = deferred()
  const api = {
    async getUpdates(cursor, abortSignal) {
      pollCount++
      if (pollCount === 1) {
        assert.equal(cursor, 'cursor-0')
        return { nextCursor: 'cursor-1', messages: [{ senderId: 'alice', contextToken: 'ctx-1', messageId: 'm1', text: 'slow', receivedAt: 1000 }] }
      }
      if (pollCount === 2) {
        assert.equal(cursor, 'cursor-1')
        throw new BotError('WEIXIN_HTTP', 'temporary 502')
      }
      if (pollCount === 3) {
        return { nextCursor: 'cursor-2', messages: [{ senderId: 'alice', contextToken: 'ctx-2', messageId: 'm2', text: '/status', receivedAt: 2000 }] }
      }
      await secondPoll.promise
      abortSignal.throwIfAborted()
      return { nextCursor: 'cursor-2', messages: [] }
    },
    async sendMessage(input) { sent.push(input) },
    async getConfig() { return {} },
    async sendTyping() {},
  }
  const client = new ClawBotWeixinClient({
    botId: 'bot@im.bot', api, store, now: () => 2500, sleep: async () => {}, readyDelayMs: 5, retryBaseMs: 1, retryMaxMs: 5,
  })
  const controller = new AbortController()
  const received = []
  const running = client.listen(async msg => {
    received.push(msg.messageId)
    if (msg.text === 'slow') await releaseSlow.promise
    await client.sendText(msg.replyTarget, msg.text === '/status' ? 'running' : 'done', controller.signal)
  }, controller.signal, () => { readyCount++ })
  await until(() => received.includes('m2'))
  assert.equal(sent.length, 1)
  assert.equal(sent[0].text, 'running')
  assert.equal(store.loadCursor('bot@im.bot'), 'cursor-2')
  assert.ok(readyCount >= 2)
  releaseSlow.resolve()
  await until(() => sent.length === 2)
  assert.equal(sent[1].text, 'done')
  controller.abort()
  secondPoll.resolve()
  await running

  // 遇到 errcode -14 立即停止监听，不进入无限重连。
  const logs = []
  let expiredPolls = 0
  const expiredClient = new ClawBotWeixinClient({
    botId: 'bot@im.bot',
    api: {
      async getUpdates() { expiredPolls++; throw new BotError('WEIXIN_SESSION_EXPIRED', 'expired') },
      async sendMessage() {}, async getConfig() { return {} }, async sendTyping() {},
    },
    log: { info() {}, warn() {}, error: value => logs.push(value) },
    sleep: async () => {},
  })
  await assert.rejects(expiredClient.listen(async () => {}, new AbortController().signal), { code: 'WEIXIN_SESSION_EXPIRED' })
  assert.equal(expiredPolls, 1)
  assert.match(logs.join('\n'), /-14/)
})

test('长任务原 contextToken 过期后可借用同用户新鲜 token 送达，全过期则标为 expired 并支持 /result 取回', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'weixin-fallback-'))
  let store
  let bridge
  let access
  t.after(() => { access?.close(); bridge?.close(); store?.close(); rmSync(directory, { recursive: true, force: true }) })
  let now = 1_000_000
  const sent = []
  const queue = []
  let pollWake = deferred()
  const pushPoll = item => { queue.push(item); pollWake.resolve(); pollWake = deferred() }
  const api = {
    async getUpdates(cursor, abortSignal) {
      while (!queue.length) {
        if (abortSignal.aborted) abortSignal.throwIfAborted()
        await Promise.race([pollWake.promise, new Promise((_, reject) => abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true }))])
      }
      return { nextCursor: cursor, messages: queue.splice(0) }
    },
    async sendMessage(input) { sent.push(input) },
    async getConfig() { return {} },
    async sendTyping() {},
  }
  const client = new ClawBotWeixinClient({ botId: 'wx-app', api, contextTtlMs: 150_000, now: () => now, sleep: async () => {}, readyDelayMs: 5 })
  store = new BotStore(join(directory, 'state.sqlite'))
  const controller = new AbortController()
  const host = new ControlledHost()
  let turn1 = deferred()
  host.onTurn = () => turn1.promise
  let bot
  bridge = new HostInteractions(host, store, controller.signal, 10_000,
    task => Boolean(bot?.auth.allowed(task.message, ['chat.submit']) && bot.auth.isAdministrator(task.message)
      && bot.auth.canContinue(task.message, task.session)),
    task => bot?.application.commandAllowed(task.message, 'interaction.input') === true)
  const integration = { host, interactions: bridge }
  const gateway = new DshHostGateway(host, host.workspaces, store, integration)
  const adapter = new WeixinAdapter({ botId: 'wx-app', baseURL: 'https://ilink.example.invalid', tokenRef: 'wx-app' }, client, { contexts: store })
  bot = createBot({
    config: { workspaceId: 'w1', groupSessionMode: 'shared', timeoutMs: 10_000, recoveryIntervalMs: 5_000 },
    store, gateway, log: { info() {}, warn() {}, error() {} },
    channels: [{ platform: 'weixin', accountId: 'wx-app', adapter, authorization: {
      platform: 'weixin', accountId: 'wx-app', ownerUserId: 'alice', allowedUserIds: ['alice'], allowedGroupIds: [], publicChat: false,
    } }],
  })
  access = integration.access = new HostAccess(host, store, bot.auth)
  const running = bot.run(controller.signal)
  try {
    // 场景 A：M1 在 t=0 带 ctx-1 发起；t=100s 用户发 /status 带 ctx-2；t=180s M1 完成（ctx-1 已过 150s），自动借用 ctx-2 送达。
    pushPoll({ senderId: 'alice', contextToken: 'ctx-1', messageId: 'm1', text: 'long task 1', receivedAt: now })
    await until(() => host.prompts.length === 1)
    now += 100_000
    pushPoll({ senderId: 'alice', contextToken: 'ctx-2', messageId: 'm2', text: '/status', receivedAt: now })
    await until(() => sent.length === 1)
    assert.equal(sent[0].contextToken, 'ctx-2')
    now += 80_000 // total +180s for m1, +80s for m2
    turn1.resolve({ text: 'answer-with-fallback' })
    await until(() => sent.length === 2)
    assert.equal(sent[1].text, 'answer-with-fallback')
    assert.equal(sent[1].contextToken, 'ctx-2')
    assert.equal(store.getOutbox(requestIdFor({ platform: 'weixin', botId: 'wx-app', chatType: 'direct', chatId: 'alice', messageId: 'm1' }) + ':result').state, 'sent')

    // 场景 B：M3 发起后无新消息且超时 180s，DeliveryService 在 claim 前拦截并标为 expired（而非 unknown），随后 /result 用 ctx-3 取回。
    turn1 = deferred()
    now += 200_000 // 让 ctx-2 也彻底过期
    pushPoll({ senderId: 'alice', contextToken: 'ctx-3', messageId: 'm3', text: 'long task 2', receivedAt: now })
    await until(() => host.prompts.length === 2)
    now += 180_000
    turn1.resolve({ text: 'expired-answer' })
    const m3OutboxId = requestIdFor({ platform: 'weixin', botId: 'wx-app', chatType: 'direct', chatId: 'alice', messageId: 'm3' }) + ':result'
    await until(() => store.getOutbox(m3OutboxId)?.state === 'expired')
    assert.equal(sent.length, 2)
    pushPoll({ senderId: 'alice', contextToken: 'ctx-4', messageId: 'm4', text: '/result', receivedAt: now })
    await until(() => sent.length === 3)
    assert.match(sent[2].text, /expired-answer/)
    assert.equal(sent[2].contextToken, 'ctx-4')
  } finally {
    controller.abort()
    await running
  }
})

test('输入态心跳：快消息不触发，慢消息缓存 ticket、定时续期并在回复前取消，接口异常不阻断回复', async () => {
  const calls = []
  let pollServed = false
  let now = 1000
  const releaseSlow = deferred()
  const fastDone = deferred()
  const slowDone = deferred()
  const queue = [
    { senderId: 'alice', contextToken: 'c1', messageId: 'fast', text: 'hi', receivedAt: 1000 },
  ]
  let wake = deferred()
  const api = {
    async getUpdates(cursor, abortSignal) {
      if (!pollServed) { pollServed = true; return { nextCursor: cursor, messages: queue.splice(0) } }
      while (!queue.length) {
        if (abortSignal.aborted) abortSignal.throwIfAborted()
        await Promise.race([wake.promise, new Promise((_, reject) => abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true }))])
      }
      return { nextCursor: cursor, messages: queue.splice(0) }
    },
    async sendMessage(input) { calls.push({ type: 'send', text: input.text }) },
    async getConfig(userId) { calls.push({ type: 'getConfig', userId }); return { typingTicket: 'ticket-1' } },
    async sendTyping(userId, ticket, status) { calls.push({ type: 'typing', userId, ticket, status }) },
  }
  const client = new ClawBotWeixinClient({
    botId: 'wx', api, now: () => now, typingDelayMs: 30, typingRefreshMs: 25,
    readyDelayMs: 5,
  })
  const adapter = new WeixinAdapter({ botId: 'wx', baseURL: 'https://ilink.example.invalid', tokenRef: 'wx' }, client)
  const controller = new AbortController()
  const running = runBot(adapter, async message => {
    if (message.messageId === 'fast') { fastDone.resolve(); return 'fast-reply' }
    if (message.messageId === 'slow-1') { await releaseSlow.promise; slowDone.resolve(); return 'slow-reply-1' }
    await new Promise(resolve => setTimeout(resolve, 50))
    return 'slow-reply-2'
  }, controller.signal)
  try {
    await fastDone.promise
    await until(() => calls.some(c => c.type === 'send' && c.text === 'fast-reply'))
    assert.equal(calls.some(c => c.type === 'getConfig' || c.type === 'typing'), false)

    // 慢消息触发一次 getConfig 与 typing(status=1)，并在发送前发 typing(status=2)
    queue.push({ senderId: 'alice', contextToken: 'c2', messageId: 'slow-1', text: 'slow', receivedAt: now })
    wake.resolve(); wake = deferred()
    await until(() => calls.filter(c => c.type === 'typing' && c.status === 1).length >= 2)
    releaseSlow.resolve()
    await slowDone.promise
    await until(() => calls.some(c => c.type === 'send' && c.text === 'slow-reply-1'))
    await until(() => calls.some(c => c.type === 'typing' && c.status === 2))
    assert.equal(calls.filter(c => c.type === 'getConfig').length, 1)

    // 缓存未过期，第二条慢消息复用 typing_ticket；即使 sendTyping 抛错也不阻断正常回复
    api.sendTyping = async () => { throw new Error('typing failed') }
    queue.push({ senderId: 'alice', contextToken: 'c3', messageId: 'slow-2', text: 'slow2', receivedAt: now })
    wake.resolve(); wake = deferred()
    await until(() => calls.some(c => c.type === 'send' && c.text === 'slow-reply-2'))
    assert.equal(calls.filter(c => c.type === 'getConfig').length, 1)
  } finally {
    controller.abort()
    await running
  }
})

// ---- 以下为自动发现本机凭据与默认运行时装配的离线测试 ----

test('readDeployment 自动加载已扫码微信凭据，支持环境变量覆盖与 WEIXIN_ENABLED=0 停用', t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'weixin-deploy-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const baseEnv = { CHAT_BOT_WORKSPACE_ID: 'w1', CHAT_BOT_DATA_DIR: dataDir }
  assert.equal(readDeployment(baseEnv), undefined)

  const store = new WeixinLocalStore(join(dataDir, 'weixin'))
  store.saveCredentials(credentials)
  const auto = readDeployment(baseEnv)
  assert.equal(auto.channels.length, 1)
  assert.deepEqual(auto.channels[0], {
    platform: 'weixin', accountId: 'bot@im.bot', ownerUserId: 'owner@im.wechat',
    baseURL: 'https://ilink.example.invalid', tokenRef: 'bot@im.bot',
    allowedUserIds: [], allowedGroupIds: [], adminUserIds: [],
    replyTtlMs: undefined, publicChat: true,
  })

  const overridden = readDeployment({
    ...baseEnv,
    WEIXIN_OWNER_USER_ID: 'custom-owner',
    WEIXIN_BOT_BASE_URL: 'https://override.example.invalid',
    WEIXIN_ADMIN_USER_IDS: 'admin-1, admin-2',
    WEIXIN_REPLY_TTL_MS: '180000',
  })
  assert.equal(overridden.channels[0].ownerUserId, 'custom-owner')
  assert.equal(overridden.channels[0].baseURL, 'https://override.example.invalid')
  assert.deepEqual(overridden.channels[0].adminUserIds, ['admin-1', 'admin-2'])
  assert.equal(overridden.channels[0].replyTtlMs, 180_000)

  assert.equal(readDeployment({ ...baseEnv, WEIXIN_ENABLED: '0' }), undefined)
  assert.equal(readDeployment({ ...baseEnv, CHAT_BOT_CHANNELS: '[]' }), undefined)

  const enriched = readDeployment({ ...baseEnv, WEIXIN_BOT_ID: 'bot@im.bot' })
  assert.equal(enriched.channels[0].ownerUserId, 'owner@im.wechat')
  assert.equal(enriched.channels[0].baseURL, 'https://ilink.example.invalid')
  assert.throws(() => readDeployment({ ...baseEnv, WEIXIN_BOT_ID: 'unregistered-bot' }), /ownerUserId/)
})

test('startDshBot 默认装配 ClawBot 微信客户端并支持外部工厂覆盖与缺失凭据报错', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'weixin-runtime-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const store = new WeixinLocalStore(join(dataDir, 'weixin'))
  store.saveCredentials(credentials)

  const deployment = readDeployment({ CHAT_BOT_WORKSPACE_ID: 'w1', CHAT_BOT_DATA_DIR: dataDir })
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })

  const sent = []
  const queue = [
    { message_type: 1, from_user_id: 'owner@im.wechat', message_id: 1, context_token: 'ctx-1', create_time_ms: Date.now(),
      item_list: [{ type: 1, text_item: { text: '你好 DSH' } }] },
    { message_type: 1, from_user_id: 'owner@im.wechat', message_id: 2, context_token: 'ctx-2', create_time_ms: Date.now(),
      item_list: [{ type: 1, text_item: { text: '/help' } }] },
  ]
  let wake = deferred()
  globalThis.fetch = async (url, init) => {
    const endpoint = new URL(String(url)).pathname
    if (endpoint === '/ilink/bot/getupdates') {
      while (!queue.length) {
        if (init.signal.aborted) throw init.signal.reason
        await Promise.race([wake.promise, new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }))])
      }
      return json({ ret: 0, get_updates_buf: 'cursor-1', msgs: queue.splice(0) })
    }
    if (endpoint === '/ilink/bot/sendmessage') {
      sent.push({ headers: init.headers, body: JSON.parse(init.body) })
      return json({ ret: 0 })
    }
    if (endpoint === '/ilink/bot/getconfig' || endpoint === '/ilink/bot/sendtyping') return json({ ret: 0 })
    throw new Error('unexpected fetch: ' + endpoint)
  }

  const host = new ControlledHost()
  host.onTurn = async () => ({ text: '来自 **DSH** 的回答' })
  const hostContext = {
    sessionController: host, workspaceRegistry: host.workspaces,
    agents: host.agents, tools: host.tools, on: host.on.bind(host),
  }
  const controller = new AbortController()
  const running = startDshBot(deployment.config, deployment.channels, hostContext, controller.signal,
    { info() {}, warn() {}, error() {} }, { env: {} })
  try {
    await until(() => sent.length === 2)
    const answerReply = sent.find(item => item.body.msg.context_token === 'ctx-1')
    const helpReply = sent.find(item => item.body.msg.context_token === 'ctx-2')
    assert.ok(answerReply && helpReply)
    assert.equal(answerReply.headers.Authorization, 'Bearer secret-bot-token')
    assert.equal(answerReply.body.msg.item_list[0].text_item.text, '来自 DSH 的回答')
    assert.match(helpReply.body.msg.item_list[0].text_item.text, /\/new/)
  } finally {
    controller.abort()
    await running
  }

  // 外部注入 weixinClientFactory 仍优先于默认 ClawBot 客户端
  const overrideController = new AbortController()
  let overrideCalled = false
  const overrideRunning = startDshBot(deployment.config, deployment.channels, hostContext, overrideController.signal,
    { info() {}, warn() {}, error() {} }, {
      env: {},
      weixinClientFactory: () => {
        overrideCalled = true
        return {
          async listen(_receive, signal, ready) {
            ready?.()
            await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
          },
          async sendText() {},
        }
      },
    })
  await until(() => overrideCalled)
  overrideController.abort()
  await overrideRunning

  // 未扫码且无环境变量令牌时，拒绝启动并提示 WEIXIN_TOKEN
  const emptyDir = mkdtempSync(join(tmpdir(), 'weixin-missing-'))
  t.after(() => rmSync(emptyDir, { recursive: true, force: true }))
  const missing = readDeployment({ CHAT_BOT_WORKSPACE_ID: 'w1', CHAT_BOT_DATA_DIR: emptyDir,
    WEIXIN_BOT_ID: 'missing@im.bot', WEIXIN_OWNER_USER_ID: 'owner@im.wechat' })
  await assert.rejects(startDshBot(missing.config, missing.channels, hostContext, new AbortController().signal,
    { info() {}, warn() {}, error() {} }, { env: {} }), { code: 'WEIXIN_TOKEN' })
})

// ---- 以下为 V2 语音转文字、引用消息上下文与 CDN AES-128-ECB 加密附件的离线测试 ----

function encryptAes128Ecb(plain, key) {
  const cipher = createCipheriv('aes-128-ecb', key, null)
  return Buffer.concat([cipher.update(plain), cipher.final()])
}

test('extractInboundMessage 分离正文、语音转写与 quotedText，不在协议层拼接引用前缀', () => {
  const voice = extractInboundMessage({
    message_type: 1, from_user_id: 'alice', message_id: 101, context_token: 'ctx-v',
    item_list: [{ type: 3, voice_item: { text: '帮我看看这个报错' } }],
  })
  assert.equal(voice.text, '帮我看看这个报错')
  assert.equal(voice.quotedText, undefined)

  const quotedText = extractInboundMessage({
    message_type: 1, from_user_id: 'alice', message_id: 102, context_token: 'ctx-q1',
    item_list: [{
      type: 1, text_item: { text: '这是什么原因？' },
      ref_msg: { message_item: { type: 1, text_item: { text: 'TypeError: x is undefined' } } },
    }],
  })
  assert.equal(quotedText.text, '这是什么原因？')
  assert.equal(quotedText.quotedText, 'TypeError: x is undefined')

  const quotedVoiceAndTitle = extractInboundMessage({
    message_type: 1, from_user_id: 'alice', message_id: 103, context_token: 'ctx-q2',
    item_list: [{
      type: 1, text_item: { text: '总结一下' },
      ref_msg: { message_item: { type: 3, voice_item: { text: '周四下午提交报告' } } },
    }],
  })
  assert.equal(quotedVoiceAndTitle.text, '总结一下')
  assert.equal(quotedVoiceAndTitle.quotedText, '周四下午提交报告')

  const quotedTitleOnly = extractInboundMessage({
    message_type: 1, from_user_id: 'alice', message_id: 104, context_token: 'ctx-q3',
    item_list: [{ type: 1, text_item: { text: '补充说明' }, ref_msg: { title: '历史摘要标题' } }],
  })
  assert.equal(quotedTitleOnly.text, '补充说明')
  assert.equal(quotedTitleOnly.quotedText, '历史摘要标题')
})

test('parseAesKey 兼容三种密钥格式，downloadWeixinMedia 支持加密下载、明文兜底与域名校验', async () => {
  const key = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
  assert.deepEqual(parseAesKey('00112233445566778899aabbccddeeff'), key)
  assert.deepEqual(parseAesKey(key.toString('base64')), key)
  assert.deepEqual(parseAesKey(Buffer.from('00112233445566778899aabbccddeeff', 'ascii').toString('base64')), key)
  assert.throws(() => parseAesKey('bad-key'), { code: 'WEIXIN_MEDIA_KEY' })

  const png = readFileSync(join('tests', 'fixtures', 'qq-vision.png'))
  const encrypted = encryptAes128Ecb(png, key)
  const calls = []
  const mediaFetch = async (url, init) => {
    calls.push({ url: String(url), credentials: init.credentials })
    if (calls.length === 1) return new Response(encrypted, { status: 200 })
    if (calls.length === 2) return new Response(Buffer.from('plain-hello'), { status: 200 })
    return new Response(null, { status: 302, headers: { location: 'https://evil.example.invalid/steal' } })
  }
  const collect = async iter => {
    const chunks = []
    for await (const chunk of iter) chunks.push(Buffer.from(chunk))
    return Buffer.concat(chunks)
  }
  const decrypted = await collect(downloadWeixinMedia(
    { encryptQueryParam: 'enc/param+1', aesKey: Buffer.from('00112233445566778899aabbccddeeff', 'ascii').toString('base64') },
    { fetch: mediaFetch, signal: signal() },
  ))
  assert.deepEqual(decrypted, png)
  assert.equal(calls[0].url, 'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=enc%2Fparam%2B1')
  assert.equal(calls[0].credentials, 'omit')

  const plain = await collect(downloadWeixinMedia(
    { fullUrl: 'https://novac2c.cdn.weixin.qq.com/c2c/raw?id=1' },
    { fetch: mediaFetch, signal: signal() },
  ))
  assert.equal(plain.toString('utf8'), 'plain-hello')
  assert.equal(calls[1].url, 'https://novac2c.cdn.weixin.qq.com/c2c/raw?id=1')

  await assert.rejects(collect(downloadWeixinMedia({ fullUrl: 'https://evil.example.invalid/x' }, { fetch: mediaFetch, signal: signal() })),
    { code: 'WEIXIN_MEDIA_URL' })
  await assert.rejects(collect(downloadWeixinMedia({ encryptQueryParam: 'redir' }, { fetch: mediaFetch, signal: signal() })),
    { code: 'WEIXIN_MEDIA_URL' })
})

test('微信加密图片、文档与引用文件在鉴权后才下载解密并进入 DSH 任务，调试日志不泄露密钥与地址', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'weixin-media-e2e-'))
  let store
  let bridge
  let access
  t.after(() => { access?.close(); bridge?.close(); store?.close(); rmSync(dir, { recursive: true, force: true }) })
  const key = Buffer.from('0123456789abcdef0123456789abcdef', 'hex')
  const png = readFileSync(join('tests', 'fixtures', 'qq-vision.png'))
  const docText = Buffer.from('微信文档正文：项目截止周五。', 'utf8')
  const quotedText = Buffer.from('引用文件正文：预算 500 元。', 'utf8')
  const payloads = new Map([
    ['img-param', encryptAes128Ecb(png, key)],
    ['doc-param', encryptAes128Ecb(docText, key)],
    ['quote-param', encryptAes128Ecb(quotedText, key)],
  ])
  const cdnCalls = []
  const mediaFetch = async url => {
    const param = new URL(String(url)).searchParams.get('encrypted_query_param')
    cdnCalls.push(param)
    return new Response(payloads.get(param), { status: 200 })
  }

  const queue = [
    // 未授权用户发加密图片，核心鉴权失败后不得触发 CDN 下载
    { message_type: 1, from_user_id: 'bob', message_id: 'unauth-img', context_token: 'ctx-b', create_time_ms: Date.now(),
      item_list: [{ type: 2, image_item: { media: { encrypt_query_param: 'img-param', aes_key: key.toString('base64') } } }] },
    // 授权用户单独发加密图片
    { message_type: 1, from_user_id: 'alice', message_id: 'auth-img', context_token: 'ctx-a1', create_time_ms: Date.now(),
      item_list: [{ type: 2, image_item: { aeskey: '0123456789abcdef0123456789abcdef', media: { encrypt_query_param: 'img-param' } } }] },
    // 授权用户发加密文档
    { message_type: 1, from_user_id: 'alice', message_id: 'auth-doc', context_token: 'ctx-a2', create_time_ms: Date.now(),
      item_list: [
        { type: 1, text_item: { text: '读一下这个文件' } },
        { type: 4, file_item: { file_name: 'notes.txt', media: { encrypt_query_param: 'doc-param',
          aes_key: Buffer.from('0123456789abcdef0123456789abcdef', 'ascii').toString('base64') } } },
      ] },
    // 授权用户引用历史加密文件提问
    { message_type: 1, from_user_id: 'alice', message_id: 'auth-quote-doc', context_token: 'ctx-a3', create_time_ms: Date.now(),
      item_list: [{
        type: 1, text_item: { text: '里面的预算是多少？' },
        ref_msg: { message_item: { type: 4, file_item: { file_name: 'budget.txt',
          media: { encrypt_query_param: 'quote-param', aes_key: key.toString('base64') } } } },
      }] },
  ]
  const logs = []
  const sent = []
  let wake = deferred()
  const apiFetch = async (url, init) => {
    const endpoint = new URL(String(url)).pathname
    if (endpoint === '/ilink/bot/getupdates') {
      while (!queue.length) {
        if (init.signal.aborted) throw init.signal.reason
        await Promise.race([wake.promise, new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }))])
      }
      return json({ ret: 0, get_updates_buf: 'c1', msgs: queue.splice(0) })
    }
    if (endpoint === '/ilink/bot/sendmessage') { sent.push(JSON.parse(init.body)); return json({ ret: 0 }) }
    return json({ ret: 0 })
  }
  const api = new IlinkApi({ token: 'tok', fetch: apiFetch, debugProtocol: true, log: { info: v => logs.push(v), warn() {} } })
  const client = new ClawBotWeixinClient({ botId: 'wx-app', api, mediaFetch, readyDelayMs: 5 })
  store = new BotStore(join(dir, 'state.sqlite'))
  const fileStore = new LocalFileStore(join(dir, 'files'), store)
  const controller = new AbortController()
  const host = new ControlledHost()
  host.onTurn = async request => ({ text: '已处理：' + request.content.at(-1).text })
  bridge = new HostInteractions(host, store, controller.signal, 10_000, () => true, () => false)
  const integration = { host, interactions: bridge }
  const gateway = new DshHostGateway(host, host.workspaces, store, integration, {
    readOnDemand: true,
    async prepareInputs({ files }) {
      const read = []
      for (const f of files) {
        const chunks = []
        for await (const c of await fileStore.open(f.id, controller.signal)) chunks.push(Buffer.from(c))
        read.push({ name: f.name, bytes: Buffer.concat(chunks) })
      }
      return [{ type: 'text', text: JSON.stringify(read.map(r => [r.name, r.bytes.byteLength])) }]
    },
  })
  const adapter = new WeixinAdapter({ botId: 'wx-app', baseURL: 'https://ilink.example.invalid', tokenRef: 'wx-app' }, client, { contexts: store })
  const bot = createBot({
    config: { workspaceId: 'w1', groupSessionMode: 'shared', timeoutMs: 10_000, recoveryIntervalMs: 5_000 },
    store, gateway, fileStore, log: { info() {}, warn() {}, error() {} },
    channels: [{ platform: 'weixin', accountId: 'wx-app', adapter, authorization: {
      platform: 'weixin', accountId: 'wx-app', ownerUserId: 'alice', allowedUserIds: ['alice'], allowedGroupIds: [], publicChat: false,
    } }],
  })
  access = integration.access = new HostAccess(host, store, bot.auth)
  const running = bot.run(controller.signal)
  try {
    await until(() => sent.length === 4)
    assert.deepEqual(cdnCalls, ['img-param', 'doc-param', 'quote-param'])
    assert.equal(host.prompts.length, 3)
    // 单独发图片自动生成看图提示词
    assert.match(host.prompts[0].content.at(-1).text, /图片/)
    assert.match(JSON.stringify(host.prompts[0].content), new RegExp(String(png.byteLength)))
    assert.match(JSON.stringify(host.prompts[1].content), new RegExp(String(docText.byteLength)))
    assert.match(JSON.stringify(host.prompts[2].content), new RegExp(String(quotedText.byteLength)))
    // 协议调试日志不泄露密钥或下载参数
    assert.doesNotMatch(logs.join('\n'), /img-param|doc-param|quote-param|0123456789abcdef/)
  } finally {
    controller.abort()
    await running
  }
})

// ---- 以下为 code-review 回归测试 ----

test('canReply 取消时不标 expired，REPLY_MISMATCH 标 blocked', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'weixin-canreply-abort-'))
  let store
  t.after(() => { store?.close(); rmSync(dir, { recursive: true, force: true }) })
  store = new BotStore(join(dir, 'state.sqlite'))
  const client = new ClawBotWeixinClient({
    botId: 'wx-app',
    api: { async getUpdates() { return { messages: [], nextCursor: '' } }, async sendMessage() {}, async getConfig() { return {} }, async sendTyping() {} },
    now: () => 10_000,
  })
  const adapter = new WeixinAdapter({ botId: 'wx-app', baseURL: 'https://ilink.example.invalid', tokenRef: 'wx-app' }, client, { contexts: store })
  let address
  const listenController = new AbortController()
  const listening = adapter.listen(async d => { address = d.replyAddress }, listenController.signal)
  // 直接通过 adapter.delivery 构造或通过 client 模拟太重，改为创建 bot.delivery 测试 canSend
  listenController.abort()
  await listening

  const host = new ControlledHost()
  const gateway = new DshHostGateway(host, host.workspaces, store, { host })
  const bot = createBot({
    config: { workspaceId: 'w1', groupSessionMode: 'shared', timeoutMs: 10_000, recoveryIntervalMs: 5_000 },
    store, gateway, log: { info() {}, warn() {}, error() {} },
    channels: [{ platform: 'weixin', accountId: 'wx-app', adapter, authorization: {
      platform: 'weixin', accountId: 'wx-app', ownerUserId: 'alice', allowedUserIds: ['alice'], allowedGroupIds: [], publicChat: false,
    } }],
  })
  const message = { platform: 'weixin', botId: 'wx-app', chatType: 'direct', chatId: 'alice', senderId: 'alice', messageId: 'm-abort', text: 'hi' }
  store.putReplyContext({ id: 'weixin-ctx-ref', platform: 'weixin', accountId: 'wx-app', chatId: 'alice', messageId: 'm-abort',
    receivedAt: 10_000, data: JSON.stringify({ userId: 'alice', contextToken: 'ctx-1', receivedAt: 10_000 }) })
  const addr = { platform: 'weixin', botId: 'wx-app', chatType: 'direct', chatId: 'alice', messageId: 'm-abort', receivedAt: 10_000, version: 1, contextRef: 'weixin-ctx-ref' }
  const outbox = store.enqueueOutbox({ id: 'o-abort', routeKey: bot.router.keyFor(message), message, address: addr, kind: 'result', text: 'ok', state: 'ready' })
  bot.channels.ready('weixin', 'wx-app')

  const aborted = new AbortController()
  aborted.abort()
  assert.equal(await bot.application.delivery.canSend(outbox, false, aborted.signal), false)
  assert.equal(store.getOutbox('o-abort').state, 'ready')

  const mismatch = store.enqueueOutbox({ id: 'o-mismatch', routeKey: bot.router.keyFor(message), message,
    address: { ...addr, contextRef: 'missing-ref' }, kind: 'result', text: 'ok', state: 'ready' })
  assert.equal(await bot.application.delivery.canSend(mismatch, false, new AbortController().signal), false)
  assert.equal(store.getOutbox('o-mismatch').state, 'blocked')
})

test('listen 在批次中途取消时不推进游标', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'weixin-cursor-abort-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new WeixinLocalStore(dir)
  store.saveCursor('wx-app', 'cursor-old')
  const controller = new AbortController()
  let nowCalls = 0
  const client = new ClawBotWeixinClient({
    botId: 'wx-app', store,
    now: () => {
      if (++nowCalls === 1) controller.abort()
      return Date.now()
    },
    api: {
      async getUpdates() {
        return {
          nextCursor: 'cursor-new',
          messages: [
            { senderId: 'alice', contextToken: 'c1', messageId: '1', text: 'first', receivedAt: Date.now() },
            { senderId: 'alice', contextToken: 'c2', messageId: '2', text: 'second', receivedAt: Date.now() },
          ],
        }
      },
      async sendMessage() {}, async getConfig() { return {} }, async sendTyping() {},
    },
  })
  const delivered = []
  await client.listen(async msg => { delivered.push(msg.messageId) }, controller.signal)
  assert.equal(delivered.length, 1)
  assert.equal(store.loadCursor('wx-app'), 'cursor-old')
})

test('引用消息在核心按自定义命令前缀正确分发，普通文本才注入 [引用消息] 到模型输入', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'weixin-quote-core-'))
  let store
  let bridge
  let access
  t.after(() => { access?.close(); bridge?.close(); store?.close(); rmSync(dir, { recursive: true, force: true }) })
  const sent = []
  const queue = [
    { message_type: 1, from_user_id: 'alice', message_id: 'q-cmd', context_token: 'c1', create_time_ms: Date.now(),
      item_list: [{ type: 1, text_item: { text: '!help' }, ref_msg: { message_item: { type: 1, text_item: { text: '旧消息' } } } }] },
    { message_type: 1, from_user_id: 'alice', message_id: 'q-chat', context_token: 'c2', create_time_ms: Date.now(),
      item_list: [{ type: 1, text_item: { text: '解释一下' }, ref_msg: { message_item: { type: 1, text_item: { text: '报错原文' } } } }] },
  ]
  let wake = deferred()
  const api = new IlinkApi({ token: 'tok', fetch: async (url, init) => {
    const endpoint = new URL(String(url)).pathname
    if (endpoint === '/ilink/bot/getupdates') {
      while (!queue.length) {
        if (init.signal.aborted) throw init.signal.reason
        await Promise.race([wake.promise, new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }))])
      }
      return json({ ret: 0, get_updates_buf: 'c1', msgs: queue.splice(0) })
    }
    if (endpoint === '/ilink/bot/sendmessage') { sent.push(JSON.parse(init.body)); return json({ ret: 0 }) }
    return json({ ret: 0 })
  } })
  const client = new ClawBotWeixinClient({ botId: 'wx-app', api, readyDelayMs: 5 })
  store = new BotStore(join(dir, 'state.sqlite'))
  const controller = new AbortController()
  const host = new ControlledHost()
  host.onTurn = async () => ({ text: '已解释' })
  bridge = new HostInteractions(host, store, controller.signal, 10_000, () => true, () => false)
  const integration = { host, interactions: bridge }
  const gateway = new DshHostGateway(host, host.workspaces, store, integration)
  const adapter = new WeixinAdapter({ botId: 'wx-app', baseURL: 'https://ilink.example.invalid', tokenRef: 'wx-app' }, client, { contexts: store })
  const bot = createBot({
    config: { workspaceId: 'w1', groupSessionMode: 'shared', timeoutMs: 10_000, recoveryIntervalMs: 5_000, commandPrefixes: ['!'] },
    store, gateway, log: { info() {}, warn() {}, error() {} },
    channels: [{ platform: 'weixin', accountId: 'wx-app', adapter, authorization: {
      platform: 'weixin', accountId: 'wx-app', ownerUserId: 'alice', allowedUserIds: ['alice'], allowedGroupIds: [], publicChat: false,
    } }],
  })
  access = integration.access = new HostAccess(host, store, bot.auth)
  const running = bot.run(controller.signal)
  try {
    await until(() => sent.length === 2)
    assert.equal(host.prompts.length, 1)
    assert.equal(host.prompts[0].content.at(-1).text, '[引用消息]\n报错原文\n\n解释一下')
    assert.ok(sent.some(item => /!new/.test(item.msg.item_list[0].text_item.text)))
  } finally {
    controller.abort()
    await running
  }
})

test('CDN 下载拒绝 HTTP 降级与非默认端口，非法 aesKey 在发起请求前即拒绝', async () => {
  let fetchCalls = 0
  const mediaFetch = async () => { fetchCalls++; return new Response(Buffer.from('x'), { status: 200 }) }
  const consume = async iter => { for await (const _ of iter) { /* drain */ } }
  await assert.rejects(consume(downloadWeixinMedia({ fullUrl: 'http://novac2c.cdn.weixin.qq.com/c2c/a' }, { fetch: mediaFetch, signal: signal() })),
    { code: 'WEIXIN_MEDIA_URL' })
  await assert.rejects(consume(downloadWeixinMedia({ fullUrl: 'https://novac2c.cdn.weixin.qq.com:8443/c2c/a' }, { fetch: mediaFetch, signal: signal() })),
    { code: 'WEIXIN_MEDIA_URL' })
  await assert.rejects(consume(downloadWeixinMedia({ encryptQueryParam: 'p', aesKey: 'bad-key' }, { fetch: mediaFetch, signal: signal() })),
    { code: 'WEIXIN_MEDIA_KEY' })
  assert.equal(fetchCalls, 0)
})
