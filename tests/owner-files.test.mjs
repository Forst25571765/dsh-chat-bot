import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, symlinkSync, linkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buffer } from 'node:stream/consumers'
import { setupBot, until } from './support/bot-runtime.mjs'
import { OwnerDeliveries } from '../dist/host/owner-deliveries.js'
import { attachmentReadBridge } from '../dist/host/dsh-files.js'
import { LocalFileStore } from '../dist/storage/file-store.js'
import { readCoreBotConfig } from '../dist/runtime/config.js'
import { createCommandRegistry } from '../dist/commands/index.js'
import { requestIdFor } from '../dist/core/session-router.js'

const file = (name, data = 'original', sourceId = name) => ({
  sourceId, name, mediaType: 'text/plain', async *open() { yield Buffer.from(data) },
})
const files = (...items) => ({ incomingFiles: items })
const codes = text => text.match(/\b[A-F0-9]{10}\b/g) ?? []
const manifest = request => JSON.parse(request.content.find(p => p.text?.includes('"output":')).text.split('\n').at(-1))
const present = (host, session, path, turn = session.turn) => host.event(session, 'deliverables/presented', { turn, callId: 'present', files: [{ path }] })
const base = { platform: 'qq', botId: 'qq-app', senderId: 'alice', chatId: 'alice', chatType: 'direct' }

async function setup(t, options = {}, previous) {
  const root = previous?.root ?? mkdtempSync(join(tmpdir(), 'bot-owner-'))
  if (!previous) t.after(() => rmSync(root, { recursive: true, force: true }))
  let runtime
  const storage = new LocalFileStore(join(root, 'data'), { attachmentUses: id => runtime.store.attachmentUses(id) })
  const reader = { open: (...args) => runtime.bot.application.services.files.open(...args) }
  const ownerDeliveries = new OwnerDeliveries(join(root, 'work'), storage, reader, options.files)
  runtime = await setupBot(t, { host: previous?.host, directory: join(root, 'state'),
    config: { ownerNative: true, workspaceIds: ['w2'], ...options },
    fileStore: storage, dshFiles: attachmentReadBridge, ownerDeliveries })
  const downloads = []
  for (const channel of [runtime.qq, runtime.weixin]) {
    channel.sendFiles = async (address, transfers, signal) => {
      for (const transfer of transfers) {
        const data = await buffer(await transfer.open(signal))
        downloads.push({ address, data: data.toString(), file: transfer.file })
      }
    }
  }
  const send = async (messageId, text, incoming, channel = runtime.qq) => {
    await channel.publish({ messageId, text }, incoming)
    return channel.sent.find(row => row.messageId === messageId)?.text
  }
  return { ...runtime, downloads, storage, root, send }
}

test('原生新建只在显式开启后生效，主人和管理员分开授权', async t => {
  const env = { CHAT_BOT_WORKSPACE_ID: 'w1' }
  assert.equal(readCoreBotConfig(env).ownerNative, false)
  assert.equal(readCoreBotConfig({ ...env, CHAT_BOT_OWNER_NATIVE: '1' }).ownerNative, true)
  assert.throws(() => readCoreBotConfig({ ...env, CHAT_BOT_OWNER_NATIVE: '2' }))
  const { qq, host, policies, send, bot } = await setup(t)
  policies[0].adminUserIds.push('bob')
  const bob = { senderId: 'bob', chatId: 'bob' }
  await qq.publish({ ...bob, text: '/new', messageId: 'admin' })
  await qq.publish({ chatType: 'group', chatId: 'group', text: '/new', messageId: 'group' })
  assert.equal(host.creates.length, 0)
  assert.equal(bot.application.commandAllowed({ ...base, ...bob, messageId: 'x' }, 'owner.files'), false)
  for (const [messageId, scope] of [['file-admin', bob], ['file-group', { chatType: 'group', chatId: 'group' }]]) {
    await qq.publish({ ...scope, messageId, text: '/file' })
    assert.match(qq.sent.at(-1).text, /主人私聊/)
  }
  assert.match(await send('n', '/new'), /原生 DSH 新会话/)
  assert.equal(host.creates.length, 1)
  const session = host.sessions.get('host-1')
  await bot.application.handler({ ...base, messageId: 'n', text: '/new' }, new AbortController().signal)
  assert.equal(host.creates.length, 1)
  await send('hi', 'hi')
  assert.equal(host.prompts.at(-1).sessionId, session.id)
  assert.equal(session.allowedTools, undefined)
  host.create = async () => { throw Error('host error') }
  assert.match(await send('error', '/new'), /处理失败/)
  assert.match(await send('current', '/history current'), /host-1/)
})

test('群内主人、私聊管理员和未选中原生会话的主人仍使用只读附件讨论', async t => {
  const { qq, host, policies, store, send } = await setup(t)
  policies[0].adminUserIds.push('bob')
  for (const message of [
    { messageId: 'owner' },
    { messageId: 'admin', senderId: 'bob', chatId: 'bob' },
    { messageId: 'group', chatType: 'group', chatId: 'group' },
  ]) {
    await qq.publish({ ...message, text: '读文件' }, files(file('doc.txt')))
    const task = store.getTask(requestIdFor({ ...base, ...message }))
    assert.equal(task.session.route.attachmentReading, true)
    assert.equal(task.ownerFiles, undefined)
  }
  assert.equal(host.prompts.length, 3)
  await send('new', '/new')
  await qq.publish({ messageId: 'old', text: '继续', replyToMessageId: 'owner' })
  assert.equal(host.prompts.at(-1).sessionId, host.prompts[0].sessionId)
  assert.match(await send('list', '/files'), /没有可取回/)
})

test('渠道权限不足时不新建原生会话，也不下载未授权附件', async t => {
  const { send, policies, host } = await setup(t)
  const permissions = ['session.reset', 'chat.submit', 'file.read', 'file.write', 'task.read']
  policies[0].permissions = permissions
  assert.match(await send('refuse', '/new'), /授权|权限/)
  assert.equal(host.creates.length, 0)
  permissions.push('history.read', 'session.resume')
  assert.match(await send('new', '/new'), /原生 DSH 新会话/)
  let reads = 0
  const input = { ...file('doc.txt'), async *open() { reads++; yield Buffer.from('x') } }
  assert.match(await send('denied', '', files(input)), /权限/)
  assert.equal(reads, 0)
  permissions.push('file.send')
  assert.match(await send('authorized', '', files(input)), /已保存原件/)
  assert.equal(reads, 1)
})

test('file 和 files 同步启用和停用，允许显式替换默认别名', () => {
  for (const options of [{}, { ownerNative: true, disabled: ['owner.files'] }]) {
    const registry = createCommandRegistry(options)
    for (const name of ['/files', '/file']) assert.equal(registry.parse(name).command, undefined)
  }
  const registry = createCommandRegistry({ ownerNative: true, aliases: { 'owner.files': ['getfile'] } })
  assert.equal(registry.parse('/file').command, undefined)
  assert.equal(registry.parse('/getfile').command, registry.get('owner.files'))
})

test('文件清单分页并复用命令改名和短码选择', async t => {
  const { send, downloads } = await setup(t, { commands: { names: { 'owner.files': 'fetch' } } })
  await send('new', '/new')
  const receipt = await send('upload', '', files(...Array.from({ length: 7 }, (_, i) => file(i + '.txt', String(i)))))
  assert.match(receipt, /\/fetch [A-F0-9]{10}  0\.txt/)
  const first = await send('list', '/fetch')
  assert.equal(codes(first).length, 6)
  assert.match(first, /\/fetch page 2/)
  const second = await send('page', '/file page 2')
  assert.deepEqual(codes(second), [codes(receipt)[0]])
  await send('fetch', '/fetch ' + codes(second)[0].toLowerCase())
  assert.equal(downloads[0].data, '0')
})

for (const platform of ['qq', 'weixin']) test(platform + ' 原生附件保留原件、多轮版本和当前回合归属，下载不提交任务', async t => {
  const context = await setup(t)
  const { host, downloads, store } = context
  const send = (id, text, incoming) => context.send(id, text, incoming, context[platform])
  await send('n', '/new')
  const receipt = await send('upload', '', files(file('doc.txt')))
  assert.match(receipt, /已保存原件/)
  assert.match(receipt, /doc\.txt/)
  assert.equal(host.prompts.length, 0)
  const [original] = codes(receipt)
  assert.ok(original)
  let previous
  host.onTurn = async (request, session) => {
    const { inputs, output } = manifest(request)
    if (session.turn === 1) {
      assert.equal(readFileSync(inputs[0].path, 'utf8'), 'original')
      writeFileSync(inputs[0].path, 'modified')
    } else {
      assert.equal(inputs.length, 0)
      writeFileSync(previous, 'overwritten')
    }
    previous = join(output, 'final.txt')
    writeFileSync(previous, 'v' + session.turn)
    present(host, session, previous)
    present(host, session, '/irrelevant', 99)
    return { text: '完成' }
  }
  const first = await send('edit', '改写')
  const second = await send('more', '再精简')
  assert.match(first, /本版结果/)
  assert.match(second, /本版结果/)
  assert.equal(downloads.length, 0)
  assert.deepEqual(host.prompts.map(p => p.sessionId), ['host-1', 'host-1'])
  assert.equal(store.getTask(host.prompts[1].requestId).confirmTools, true)
  assert.match(await send('result', '/result'), /本版结果/)
  assert.equal(downloads.length, 0)
  const list = await send('list', '/files')
  assert.equal(await send('list-alias', '/file'), list)
  assert.equal(codes(list).length, 3, list)
  assert.match(list, /结果第 1 版，会话 host-1/)
  assert.match(list, /结果第 2 版，会话 host-1/)
  await send('get1', '/file ' + original)
  await send('get2', '/files ' + codes(first)[0])
  await send('get3', '/files ' + codes(second)[0])
  assert.deepEqual(downloads.map(d => d.data), ['original', 'v1', 'v2'])
  assert.equal(host.prompts.length, 2)
  assert.equal(downloads[0].address.messageId, 'get1')
  assert.match(await context.send('wrong', '/files ' + original, undefined, platform === 'qq' ? context.weixin : context.qq), /无效/)
})

test('跨工作区 /resume 使用真实工作区，切换后重放、取回和引用都不串文件', async t => {
  const { host, send, store, downloads, qq, bot } = await setup(t)
  await host.create({ workspaceId: 'w2', sessionId: 'real' })
  await send('switch', '/resume real')
  const response = await send('upload', '处理', files(file('plan.txt')))
  const [code] = codes(response)
  const task = store.getTask(host.prompts[0].requestId)
  assert.equal(task.fileScope.workspaceId, 'w2')
  assert.equal(task.session.sessionId, 'real')
  const message = { ...base, messageId: 'late', text: '/files ' + code }
  const packet = await bot.application.handler(message, new AbortController().signal, { replyAddress: { ...message, receivedAt: Date.now() } })
  await send('default', '/ws use w1')
  assert.equal(await packet.sending(new AbortController().signal), false)
  assert.match(await send('wrong', '/files ' + code), /无效/)
  assert.match(await send('wrongResult', '/result'), /没有找到/)
  assert.match(await send('wrongStop', '/stop'), /没有找到/)
  await send('new', '/new')
  await qq.publish({ messageId: 'quote', text: '处理', replyToMessageId: 'upload' })
  assert.match(qq.sent.at(-1).text, /其他会话/)
  await send('switch2', '/ws use w2')
  await send('correct', '/files ' + code)
  assert.equal(downloads.length, 1)
  assert.match(await send('new2', '/new'), /w2/)
  assert.equal(host.creates.at(-1).workspaceId, 'w2')
})

test('待处理文件必须唯一，处理失败后仍能取原件，下载时重新核验身份', async t => {
  const { send, host, policies, downloads, bot } = await setup(t)
  await send('new', '/new')
  const [a, b] = codes(await send('several', '', files(file('a.txt', 'a'), file('b.txt', 'b'))))
  assert.match(await send('ambiguous', '处理一下'), /多个/)
  assert.equal(host.prompts.length, 0)
  host.onTurn = async () => ({ kind: 'error' })
  await send('choose', '#' + b + ' 修改')
  assert.equal(manifest(host.prompts.at(-1)).inputs[0].name, 'b.txt')
  await send('followup', '继续')
  assert.deepEqual(manifest(host.prompts.at(-1)).inputs, [])
  await send('get', '/files ' + b)
  assert.equal(downloads[0].data, 'b')
  const target = { ...base, messageId: 'revoke', text: '/files ' + a }
  const signal = new AbortController().signal
  const packet = await bot.application.handler(target, signal, { replyAddress: { ...target, receivedAt: Date.now() } })
  const [transfer] = await packet.fileTransfers(signal)
  policies[0].ownerUserId = 'bob'
  assert.equal(await packet.sending(signal), false)
  await assert.rejects(transfer.open(signal))
})

test('重启保留待处理文件和原会话，处理过附件的追问继续要求确认', async t => {
  const first = await setup(t)
  await first.send('new', '/new')
  const [code] = codes(await first.send('upload', '', files(file('plan.txt'))))
  await first.shutdown()
  const second = await setup(t, {}, first)
  await second.send('process', '读取文件')
  const prompt = second.host.prompts.at(-1)
  assert.equal(prompt.sessionId, 'host-1')
  assert.equal(manifest(prompt).inputs[0].name, 'plan.txt')
  await second.shutdown()
  const third = await setup(t, {}, second)
  await third.send('get', '/files ' + code)
  assert.equal(third.downloads[0].data, 'original')
  await third.send('continue', '请继续')
  const followup = third.host.prompts.at(-1)
  assert.deepEqual(manifest(followup).inputs, [])
  assert.equal(third.store.getTask(followup.requestId).confirmTools, true)
})

test('原件过期后不能列出、按码取回或自动带入下一轮', async t => {
  const { send, storage, host, downloads } = await setup(t)
  await send('new', '/new')
  const [code] = codes(await send('upload', '', files(file('old.txt'))))
  const [id] = storage.ids()
  const { directory, file: stored } = storage.location(id)
  writeFileSync(join(directory, 'metadata.json'), JSON.stringify({ ...stored, createdAt: Date.now() - 25 * 3600_000 }))
  assert.match(await send('list', '/files'), /没有可取回/)
  assert.match(await send('get', '/files ' + code), /失效/)
  assert.equal(downloads.length, 0)
  await send('next', '继续')
  assert.deepEqual(manifest(host.prompts.at(-1)).inputs, [])
})

test('项目中的任意路径、链接、回复中的文件名不能作为交付文件', async t => {
  const { host, send, root } = await setup(t)
  await send('new', '/new')
  const other = join(root, 'secret')
  writeFileSync(other, 'private')
  host.onTurn = async (req, session) => {
    const path = join(manifest(req).output, 'link')
    if (session.turn === 2) symlinkSync(other, path)
    if (session.turn === 3) linkSync(other, path)
    if (session.turn > 1) present(host, session, session.turn === 4 ? other : path)
    return { text: '报告路径 ' + other }
  }
  for (let i = 1; i <= 4; i++) await send('x' + i, '请交付')
  assert.match(await send('list', '/files'), /没有可取回/)
})

test('处理外来附件后，当前回合及追问的审批须经主人逐次确认', async t => {
  const { host, send, store } = await setup(t)
  await send('new', '/new')
  host.onTurn = async (request, session, signal) => ({ text: await host.approve(session, signal) })
  for (const [id, answer] of [['first', '确认'], ['next', '取消']]) {
    const prompt = await send(id, '请求操作', id === 'first' ? files(file('doc.txt')) : undefined)
    assert.match(prompt, /test-tool/)
    const requestId = requestIdFor({ ...base, messageId: id })
    const [record] = store.interactionsForTask(requestId)
    assert.equal(record.nativeApproval, true)
    assert.equal(host.decisions.length, id === 'first' ? 0 : 1)
    await send(id + 'answer', '/input ' + record.id + ' ' + answer)
    await until(() => store.getTask(requestId)?.phase === 'finished')
  }
  assert.deepEqual(host.decisions, ['allowed-once', 'rejected'])
})
