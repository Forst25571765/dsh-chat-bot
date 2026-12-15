import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createDecipheriv } from 'node:crypto'
import { QqAdapter } from '../dist/channels/qq/adapter.js'
import { ClawBotWeixinClient, IlinkApi, WeixinAdapter, parseAesKey } from 'dsh-chat-bot/weixin'

const bytes = Buffer.from('中文文件内容\x00')
const transfer = { file: { name: '会议纪要.docx', sizeBytes: bytes.length },
  async *open() { yield bytes.subarray(0, 5); yield bytes.subarray(5) } }
const signal = new AbortController().signal
const direct = { platform: 'qq', botId: 'bot', chatType: 'direct', chatId: 'alice', messageId: 'download', receivedAt: Date.now() }

test('QQ 私聊以取回命令的消息 ID 被动回复，保留文件名和字节并检查回执', async () => {
  let calls = 0
  const adapter = new QqAdapter('bot', { async sendFile(target, source, opts) {
    assert.deepEqual(target, { scope: 'c2c', targetId: 'alice', msgId: 'download' })
    assert.deepEqual(source, { buffer: bytes })
    assert.deepEqual(opts, { fileName: '会议纪要.docx' })
    return { message: ++calls === 1 ? { id: 'message' } : undefined }
  } }, console)
  await adapter.sendFiles(direct, [transfer], signal)
  for (const wrong of [{ chatType: 'group' }, { botId: 'other' }, { platform: 'weixin' }]) {
    await assert.rejects(adapter.sendFiles({ ...direct, ...wrong }, [transfer], signal), /私聊/)
  }
  await assert.rejects(adapter.sendFiles(direct, [transfer], signal), /回执/)
  assert.equal(calls, 2)
  assert.equal(new QqAdapter('bot', {}, console).sendFiles, undefined)
})

function wx({ fullUrl, noParam, expires } = {}) {
  const calls = []
  let now = 1000
  const api = new IlinkApi({ baseURL: 'https://api.invalid', token: 'secret', fetch: async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url, body })
    if (url.endsWith('getuploadurl')) return Response.json(fullUrl ? { upload_full_url: fullUrl } : { upload_param: 'key+a/b' })
    return Response.json({ ret: 0 })
  } })
  const client = new ClawBotWeixinClient({ api, botId: 'bot', now: () => now, contextTtlMs: 1000,
    mediaFetch: async (url, init) => {
      assert.equal(init.method, 'POST')
      assert.equal(init.redirect, 'error')
      assert.doesNotMatch(JSON.stringify(init.headers), /secret|context/i)
      calls.push({ url, encrypted: init.body })
      if (expires) now += 1500
      return new Response(null, { status: 200, headers: noParam ? {} : { 'x-encrypted-param': 'download+param' } })
    } })
  const address = { ...direct, platform: 'weixin', receivedAt: now, contextRef: 'ref', version: 1 }
  const adapter = new WeixinAdapter({ botId: 'bot', baseURL: 'https://api.invalid', tokenRef: 'BOT' }, client,
    { contexts: { getReplyContext: () => ({ ...address, accountId: 'bot', data: JSON.stringify({ userId: 'alice', contextToken: 'context' }) }) } })
  return { calls, send: (changes = {}, file = transfer) => adapter.sendFiles({ ...address, ...changes }, [file], signal) }
}

for (const fullUrl of [undefined, 'https://cdn.weixin.qq.com/full?signature=x']) {
  test('微信申请上传地址、加密、发送 FILE 消息，CDN 地址模式 ' + (fullUrl ? '完整' : '参数'), async () => {
    const { calls, send } = wx({ fullUrl })
    await send()
    assert.equal(calls.length, 3)
    const [upload, cdn, sendmessage] = calls
    assert.match(upload.url, /ilink\/bot\/getuploadurl$/)
    assert.equal(upload.body.to_user_id, 'alice')
    assert.equal(upload.body.media_type, 3)
    assert.equal(upload.body.rawfilemd5, createHash('md5').update(bytes).digest('hex'))
    assert.equal(upload.body.rawsize, bytes.length)
    assert.equal(upload.body.filesize, cdn.encrypted.length)
    assert.equal(upload.body.no_need_thumb, true)
    assert.equal(cdn.url.href, fullUrl ?? 'https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=key%2Ba%2Fb&filekey=' + upload.body.filekey)
    assert.match(sendmessage.url, /ilink\/bot\/sendmessage$/)
    const { msg } = sendmessage.body
    assert.equal(msg.to_user_id, 'alice')
    assert.equal(msg.context_token, 'context')
    const [{ type, file_item: item }] = msg.item_list
    assert.equal(type, 4)
    assert.equal(item.file_name, transfer.file.name)
    assert.equal(item.len, String(bytes.length))
    assert.equal(item.media.encrypt_query_param, 'download+param')
    assert.equal(item.media.encrypt_type, 1)
    const key = parseAesKey(item.media.aes_key)
    assert.equal(key.toString('hex'), upload.body.aeskey)
    const decipher = createDecipheriv('aes-128-ecb', key, null)
    assert.deepEqual(Buffer.concat([decipher.update(cdn.encrypted), decipher.final()]), bytes)
  })
}

test('微信上传后撤权则不发送文件消息', async () => {
  const { send, calls } = wx()
  await assert.rejects(send({}, { ...transfer, validate: async () => {
    if (calls.length === 2) throw Error('已撤权')
  } }), /已撤权/)
  assert.equal(calls.length, 2)
})

test('微信目标不符、上传地址异常、CDN 回执缺失和上下文过期均不能继续投递', async () => {
  const forged = wx()
  await assert.rejects(forged.send({ chatId: 'bob' }))
  assert.equal(forged.calls.length, 0)
  for (const args of [{ fullUrl: 'https://outside.invalid/leak' }, { noParam: true }, { expires: true }]) {
    const { send, calls } = wx(args)
    await assert.rejects(send())
    assert.equal(calls.length, args.fullUrl ? 1 : 2)
  }
})
