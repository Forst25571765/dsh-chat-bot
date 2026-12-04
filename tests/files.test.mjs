import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { basicPermissions, filePermissions } from 'dsh-chat-bot/core'
import { requestIdFor } from '../dist/core/session-router.js'
import { setupBot } from './support/bot-runtime.mjs'

const signal = new AbortController().signal
const message = (overrides = {}) => ({ platform: 'qq', botId: 'qq-app', chatType: 'direct', chatId: 'alice',
  senderId: 'alice', messageId: 'file-message', text: '翻译这个 PDF', ...overrides })
const policies = () => [ ['qq', 'qq-app'], ['weixin', 'wx-app'] ].map(([platform, accountId]) => ({ platform, accountId,
  allowedUserIds: ['alice', 'bob'], allowedGroupIds: ['group'], adminUserIds: ['alice'], permissions: [...basicPermissions, ...filePermissions] }))
const bytes = async function* (text) { yield Buffer.from(text) }

class MemoryFiles {
  records = new Map()
  contents = new Map()
  reads = 0
  async get(id) { return this.records.get(id) }
  async put(request, stop) {
    const id = 'file-' + createHash('sha256').update(request.idempotencyKey).digest('hex')
    if (this.records.has(id)) return this.records.get(id)
    const chunks = []
    for await (const chunk of request.content) { stop.throwIfAborted(); chunks.push(Buffer.from(chunk)) }
    const body = Buffer.concat(chunks)
    const record = { id, name: request.name, mediaType: request.mediaType, sizeBytes: body.byteLength,
      scope: structuredClone(request.scope), origin: structuredClone(request.origin), createdAt: Date.now(), expiresAt: Date.now() + 60_000 }
    this.records.set(id, record); this.contents.set(id, body)
    return record
  }
  async open(id, stop) { stop.throwIfAborted(); this.reads++; return bytes(this.contents.get(id).toString()) }
  async delete(id) { this.records.delete(id); this.contents.delete(id) }
}

async function receive(context, store, source = message(), text = '%PDF private binary') {
  return context.bot.application.services.files.receive(source,
    { sourceId: 'attachment-1', name: 'source.pdf', mediaType: 'application/pdf', sizeBytes: Buffer.byteLength(text) }, bytes(text), signal)
}
function installSender(channel, fail = false) {
  channel.fileSent = []
  channel.sendFiles = async (address, transfers, stop) => {
    for (const transfer of transfers) {
      const data = []
      for await (const chunk of await transfer.open(stop)) data.push(Buffer.from(chunk))
      if (fail) throw new Error('simulated uncertain upload')
      channel.fileSent.push({ address, file: transfer.file, text: Buffer.concat(data).toString() })
    }
  }
}
function outputBridge(store) {
  return { acceptedMediaTypes: ['application/pdf'],
    async prepareInputs({ files }) { assert.equal(files[0].mediaType, 'application/pdf'); return [{ type: 'text', text: 'EXTRACTED_ATTACHMENT_TEXT' }] },
    async collectOutputs({ task, scope }, stop) {
      const result = await store.put({ sourceId: 'translation', name: 'translation.pdf', mediaType: 'application/pdf',
        idempotencyKey: task.runId + ':translation', scope, origin: { kind: 'generated', requestId: task.runId },
        content: bytes('TRANSLATED_PDF_CONTENT') }, stop)
      return [{ id: result.id }]
    },
  }
}

test('显式关闭文件能力时，上传在读取字节前拒绝', async t => {
  const storage = new MemoryFiles()
  const context = await setupBot(t, { fileStore: storage, policies: policies().map(policy => ({ ...policy, permissions: basicPermissions })) })
  let consumed = false
  const content = async function* () { consumed = true; yield Buffer.from('private') }
  await assert.rejects(context.bot.application.services.files.receive(message(),
    { sourceId: 'a', name: 'a.pdf', mediaType: 'application/pdf' }, content(), signal), /权限/)
  assert.equal(consumed, false)
  assert.equal(storage.records.size, 0)
  await context.qq.publish({ ...message(), attachments: [{ id: 'file-missing' }] })
  assert.equal(context.host.prompts.length, 0)
  assert.match(context.qq.sent.at(-1).text, /权限/)
})

test('附件不能静默退化成文字任务：存储、宿主能力或类型不满足时不提交', async t => {
  const storage = new MemoryFiles()
  const context = await setupBot(t, { fileStore: storage, policies: policies() })
  const ref = await receive(context, storage)
  await context.qq.publish({ ...message(), text: '', attachments: [ref] })
  assert.equal(context.host.prompts.length, 0)
  assert.equal(context.host.creates.length, 0)
  assert.match(context.qq.sent.at(-1).text, /未接入.*文件/)
  const noStore = await setupBot(t, { policies: policies() })
  await noStore.qq.publish({ attachments: [ref] })
  assert.match(noStore.qq.sent.at(-1).text, /文件存储/)
  assert.equal(noStore.host.prompts.length, 0)
  const wrongType = await setupBot(t, { policies: policies(), fileStore: storage, dshFiles: { acceptedMediaTypes: ['image/png'], prepareInputs: async () => [] } })
  await wrongType.qq.publish({ ...message(), attachments: [ref] })
  assert.equal(wrongType.host.prompts.length, 0)
})

test('文件按逻辑 Bot、工作区、平台账号、聊天、话题和所有者隔离，失效后不能读取', async t => {
  const storage = new MemoryFiles()
  const context = await setupBot(t, { fileStore: storage, policies: policies() })
  const ref = await receive(context, storage)
  const service = context.bot.application.services.files
  for (const other of [ { senderId: 'bob' }, { chatId: 'other-chat' }, { threadId: 'other-topic' },
    { platform: 'weixin', botId: 'wx-app' }, { chatType: 'group', chatId: 'group' } ]) {
    await assert.rejects(service.inputs(message(other), [ref], signal), /不属于/)
  }
  const record = storage.records.get(ref.id)
  for (const change of [{ botId: 'other-bot' }, { workspaceId: 'other-workspace' }, { accountId: 'other-account' }]) {
    storage.records.set(ref.id, { ...record, scope: { ...record.scope, ...change } })
    await assert.rejects(service.open(message(), ref, signal), /不属于/)
  }
  storage.records.set(ref.id, { ...record, expiresAt: Date.now() - 1 })
  await assert.rejects(service.open(message(), ref, signal), /失效/)
  assert.equal(storage.reads, 0)
})

test('文件入口按真实字节限制上传，校验名称、长度、总量及重复来源', async t => {
  const storage = new MemoryFiles()
  const context = await setupBot(t, { fileStore: storage, policies: policies(), config: { files: { maxFileBytes: 4, maxTotalBytes: 5, maxFiles: 2 } } })
  const service = context.bot.application.services.files
  await assert.rejects(receive(context, storage, message(), '12345'), /大小/)
  await assert.rejects(service.receive(message(), { sourceId: 'x', name: 'a.pdf', mediaType: 'application/pdf' }, bytes('12345'), signal), /实际大小/)
  await assert.rejects(service.receive(message(), { sourceId: 'x', name: '../a.pdf', mediaType: 'application/pdf' }, bytes('1'), signal), /名称/)
  await assert.rejects(service.receive(message(), { sourceId: 'x', name: 'a.pdf', mediaType: 'application/pdf', sizeBytes: 2 }, bytes('1'), signal), /声明不一致/)
  const first = await receive(context, storage, message(), '123')
  assert.deepEqual(await receive(context, storage, message(), '123'), first)
  const second = await receive(context, storage, message({ messageId: 'second' }), '456')
  await assert.rejects(service.inputs(message(), [first, second], signal), /总大小/)
  await assert.rejects(service.inputs(message(), [first, first], signal), /重复/)
  await assert.rejects(service.inputs(message(), [{ id: 'https://example.invalid/private.pdf' }], signal), /托管文件 ID/)
})

test('注入文件存储、DSH 文件桥和渠道发送后，可走通附件输入与文件结果', async t => {
  const storage = new MemoryFiles()
  const context = await setupBot(t, { fileStore: storage, policies: policies(), dshFiles: outputBridge(storage) })
  installSender(context.qq)
  const ref = await receive(context, storage)
  const input = message({ attachments: [ref] })
  await context.qq.publish(input)
  assert.equal(context.host.prompts.length, 1)
  assert.match(JSON.stringify(context.host.prompts[0].content), /EXTRACTED_ATTACHMENT_TEXT/)
  assert.doesNotMatch(JSON.stringify(context.host.prompts[0].content), /%PDF private binary|sourceId|expiresAt/)
  assert.equal(context.qq.fileSent.length, 1)
  assert.equal(context.qq.fileSent[0].text, 'TRANSLATED_PDF_CONTENT')
  const result = context.store.getOutbox(requestIdFor(input) + ':result')
  assert.equal(result.state, 'sent')
  assert.equal(result.files.length, 1)
  assert.deepEqual(context.store.getTask(requestIdFor(input)).inputFiles[0].id, ref.id)
  await context.qq.publish(input)
  assert.equal(context.host.prompts.length, 1)
  assert.equal(context.qq.fileSent.length, 1)
  const changed = await context.bot.application.handler({ ...input, attachments: [{ id: 'different-file' }] }, signal)
  assert.match(changed, /原请求不一致/)
})

test('不支持文件发送时明确通知，不把文件结果标为 sent', async t => {
  const storage = new MemoryFiles()
  const context = await setupBot(t, { fileStore: storage, policies: policies(), dshFiles: outputBridge(storage) })
  const input = message()
  await context.qq.publish(input)
  assert.match(context.qq.sent.at(-1).text, /尚未接入文件发送/)
  assert.equal(context.store.getOutbox(requestIdFor(input) + ':result').state, 'blocked')
  assert.equal(context.store.getOutbox(requestIdFor(input) + ':file-notice').state, 'sent')
  assert.equal(storage.reads, 0)
})

test('文件发送失败保留 unknown，原事件不重发，新 /result 可重新取回', async t => {
  const storage = new MemoryFiles()
  const context = await setupBot(t, { fileStore: storage, policies: policies(), dshFiles: outputBridge(storage) })
  installSender(context.qq, true)
  const input = message()
  await assert.rejects(context.qq.publish(input), /uncertain upload/)
  assert.equal(context.store.getOutbox(requestIdFor(input) + ':result').state, 'unknown')
  await context.qq.publish(input)
  assert.equal(context.host.prompts.length, 1)
  installSender(context.qq)
  await context.qq.publish({ text: '/result', messageId: 'new-result' })
  assert.equal(context.qq.fileSent.length, 1)
  assert.equal(context.store.getOutbox(requestIdFor(input) + ':result').state, 'unknown')
  assert.equal(context.host.prompts.length, 1)
})

test('任务输出须属于原请求，发送前撤权或失效时阻止内容访问', async t => {
  const storage = new MemoryFiles()
  const context = await setupBot(t, { fileStore: storage, policies: policies(), dshFiles: outputBridge(storage) })
  const input = message()
  installSender(context.qq)
  await context.qq.publish(input)
  const ref = context.store.getOutbox(requestIdFor(input) + ':result').files[0]
  const service = context.bot.application.services.files
  await assert.rejects(service.outputs(input, [ref], 'other-request', signal), /当前任务/)
  const transfers = await service.outputs(input, [ref], requestIdFor(input), signal)
  context.policies[0].permissions = basicPermissions
  const reads = storage.reads
  await assert.rejects(transfers[0].open(signal), /权限/)
  assert.equal(storage.reads, reads)
})

test('文件恢复只发回原账号，复核过期状态且不重新提交模型任务', async t => {
  const storage = new MemoryFiles()
  const context = await setupBot(t, { fileStore: storage, policies: policies(), dshFiles: outputBridge(storage) })
  installSender(context.qq); installSender(context.weixin)
  const input = message()
  const replyAddress = { platform: 'qq', botId: 'qq-app', chatType: 'direct', chatId: 'alice', messageId: input.messageId, receivedAt: Date.now() }
  context.bot.channels.disconnected('qq', 'qq-app')
  await context.bot.application.handler(input, signal, { replyAddress, routeBusy: false, source: context.qq.identity })
  await context.bot.application.recoverOnce(context.bot.channels, signal)
  assert.equal(context.qq.fileSent.length, 0)
  assert.equal(context.weixin.fileSent.length, 0)
  context.bot.channels.ready('qq', 'qq-app')
  await context.bot.application.recoverOnce(context.bot.channels, signal)
  await context.bot.application.recoverOnce(context.bot.channels, signal)
  assert.equal(context.qq.fileSent.length, 1)
  assert.equal(context.weixin.fileSent.length, 0)
  assert.equal(context.host.prompts.length, 1)
  const next = message({ messageId: 'expired-file-task' })
  context.bot.channels.disconnected('qq', 'qq-app')
  await context.bot.application.handler(next, signal, { replyAddress: { ...replyAddress, messageId: next.messageId }, routeBusy: false, source: context.qq.identity })
  const result = context.store.getOutbox(requestIdFor(next) + ':result')
  const file = storage.records.get(result.files[0].id)
  storage.records.set(file.id, { ...file, expiresAt: Date.now() - 1 })
  context.bot.channels.ready('qq', 'qq-app')
  await context.bot.application.recoverOnce(context.bot.channels, signal)
  assert.equal(context.store.getOutbox(result.id).state, 'expired')
  assert.equal(context.qq.fileSent.length, 1)
  assert.equal(context.host.prompts.length, 2)
})

test('文件存储临时不可读时保留待发状态，恢复后发送且不泄露原始错误', async t => {
  const storage = new MemoryFiles()
  const context = await setupBot(t, { fileStore: storage, policies: policies(), dshFiles: outputBridge(storage) })
  installSender(context.qq)
  const input = message()
  const replyAddress = { platform: input.platform, botId: input.botId, chatType: input.chatType, chatId: input.chatId,
    messageId: input.messageId, receivedAt: Date.now() }
  context.bot.channels.disconnected('qq', 'qq-app')
  await context.bot.application.handler(input, signal, { replyAddress, routeBusy: false, source: context.qq.identity })
  const get = storage.get.bind(storage)
  storage.get = async () => { throw new Error('private-file-store-url-token') }
  context.bot.channels.ready('qq', 'qq-app')
  await context.bot.application.recoverOnce(context.bot.channels, signal)
  assert.equal(context.store.getOutbox(requestIdFor(input) + ':result').state, 'ready')
  assert.doesNotMatch(JSON.stringify(context.logs), /private-file-store-url-token/)
  storage.get = get
  await context.bot.application.recoverOnce(context.bot.channels, signal)
  assert.equal(context.store.getOutbox(requestIdFor(input) + ':result').state, 'sent')
  assert.equal(context.qq.fileSent.length, 1)
  assert.equal(context.host.prompts.length, 1)
})
