import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { startDshBot } from '../dist/runtime/create-bot.js'
import { BotStore } from '../dist/storage/bot-store.js'
import { LocalFileStore } from '../dist/storage/file-store.js'
import { FakeChannel } from './support/bot-runtime.mjs'
import { ControlledHost } from './support/controlled-host.mjs'

const day = 24 * 60 * 60 * 1000
const signal = new AbortController().signal
const log = { info() {}, warn() {}, error() {} }
const chunks = async function* (buffer) { yield buffer }
const identity = { platform: 'weixin', accountId: 'wx-app' }
const source = { platform: identity.platform, botId: identity.accountId, chatType: 'direct', chatId: 'alice', senderId: 'alice' }

function pdfWithPages(...pages) {
  const fontId = 3 + pages.length * 2
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, index) => `${3 + index * 2} 0 R`).join(' ')}] >>`]
  for (const [index, text] of pages.entries()) {
    const stream = `BT /F1 12 Tf 20 30 Td (${text}) Tj ET`
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${4 + index * 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
  }
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = pdf.length
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
    return String(offset).padStart(10, '0') + ' 00000 n \n'
  })
  const xref = pdf.length
  pdf += `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Root 1 0 R /Size ${offsets.length + 1} >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf)
}

test('默认 Bot 接收原件，DSH 在独立只读会话按需读取并按实际格式处理', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-attachment-reader-'))
  const host = new ControlledHost()
  host.sessionController = host
  host.workspaceRegistry = host.workspaces
  const channel = new FakeChannel(identity.platform, identity.accountId)
  channel.replyPolicy.ttlMs = 90_000
  const tools = new Map()
  host.tools.register = (definition, options) => {
    tools.set(definition.name, { definition, options })
    return () => tools.delete(definition.name)
  }
  const controller = new AbortController()
  let ingress
  const running = startDshBot({ workspaceId: 'w1', groupSessionMode: 'shared', dataDir, timeoutMs: 60_000 },
    [{ ...identity, ownerUserId: 'alice', allowedUserIds: ['bob'], allowedGroupIds: [] }], host, controller.signal, log,
    { factories: { [identity.platform]: (_config, context) => { ingress = context.files; return channel } } })
  t.after(async () => { controller.abort(); await running; rmSync(dataDir, { recursive: true, force: true }) })
  await channel.started.promise

  await channel.publish({ messageId: 'before', text: '普通管理员操作' })
  const operatorSession = host.sessions.get(host.prompts[0].sessionId)
  const { definition: reader, options } = tools.get('read_attachment')
  assert.equal(options.when({ agent: operatorSession.agent }), false)

  const upload = (messageId, name, bytes) => ingress.receive({ ...source, messageId, text: '' },
    { sourceId: name, name, mediaType: 'application/octet-stream', sizeBytes: bytes.length }, chunks(bytes), signal)
  const other = await upload('untargeted', 'private.txt', Buffer.from('other task'))
  const pdf = await upload('read', 'report.pdf', pdfWithPages('Page one', 'The budget is 800 yuan.'))
  const text = await upload('read', 'notes.txt', Buffer.from('附件文字可以读取。'))
  const binary = await upload('read', 'unknown.bin', Buffer.from([0xff, 0x00, 0xaa]))

  const snapshots = []
  host.onTurn = async (_request, session, signal) => {
    snapshots.push({ allowed: session.allowedTools, write: session.guards[0]({ name: 'write' }),
      shell: session.guards[0]({ name: 'bash' }), visible: options.when({ agent: session.agent }) })
    const modelArgs = { agent: session.agent, signal }
    await assert.rejects(reader.execute({ fileId: other.id }, modelArgs), /当前任务已获授权/)
    const contents = []
    for (const [file, page] of [[pdf, 2], [text, 1]]) contents.push(await reader.execute({ fileId: file.id, page }, modelArgs))
    await assert.rejects(reader.execute({ fileId: binary.id }, modelArgs), /支持 Word、TXT、Markdown 和有文字层的 PDF/)
    return { text: contents.join('\n') }
  }

  await channel.publish({ messageId: 'read', text: '读取预算和备注', attachments: [pdf, text, binary] })
  const attachmentRequest = host.prompts.at(-1)
  assert.notEqual(attachmentRequest.sessionId, operatorSession.id)
  assert.ok(attachmentRequest.content.some(part => part.text.includes(pdf.id)))
  assert.ok(attachmentRequest.content.every(part => !part.text.includes('The budget is 800 yuan.')))
  assert.deepEqual(snapshots[0].allowed, ['read_attachment'])
  assert.equal(snapshots[0].visible, true)
  assert.match(snapshots[0].write, /不能执行/)
  assert.match(snapshots[0].shell, /不能执行/)
  const attachmentReply = channel.sent.find(reply => reply.messageId === 'read')
  assert.ok(attachmentReply, '未收到附件消息 read 的回复')
  assert.match(attachmentReply.text, /第 2 \/ 2 页[\s\S]*The budget is 800 yuan\.[\s\S]*附件文字可以读取/)

  await channel.publish({ messageId: 'retrieve', text: `/result ${attachmentRequest.requestId.slice(-12)}` })
  const retrievedReply = channel.sent.find(reply => reply.messageId === 'retrieve')
  assert.ok(retrievedReply, '未收到查询消息 retrieve 的回复')
  assert.match(retrievedReply.text, /The budget is 800 yuan/)
})

test('原件在活跃任务期间保留，按最后结束时间过期并在重开存储后清除', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-attachment-retention-'))
  const database = join(directory, 'bot.sqlite')
  const filesPath = join(directory, 'files')
  let now = 1_000_000
  let tasks = new BotStore(database)
  t.after(() => { tasks.close(); rmSync(directory, { recursive: true, force: true }) })
  const buildStore = () => new LocalFileStore(filesPath, tasks, () => now)
  let files = buildStore()
  const request = { sourceId: 'source', name: 'memo.txt', mediaType: 'text/plain', idempotencyKey: 'dedup-memo',
    scope: { botId: 'bot', workspaceId: 'w1', platform: source.platform, accountId: source.botId, chatType: 'direct', chatId: 'alice', ownerId: 'alice' },
    origin: { kind: 'incoming', messageId: 'memo' }, content: chunks(Buffer.from('fixture')) }
  const saved = await files.put(request, signal)
  assert.equal((await files.put({ ...request, content: chunks(Buffer.from('duplicate')) }, signal)).id, saved.id)
  assert.equal(saved.expiresAt, now + day)
  const task = { requestId: 'task', routeKey: 'route', session: { sessionId: 'session', route: {} }, message: { ...source, text: '', messageId: 'memo' },
    phase: 'submitted', afterSeq: 0, inputFiles: [saved] }
  tasks.saveTask(task)
  now += day + 1
  files.sweep()
  assert.equal((await files.get(saved.id, signal)).expiresAt, undefined)

  const finishedAt = now
  tasks.saveTask({ ...task, phase: 'finished', finishedAt })
  tasks.close()
  now = finishedAt + day + 1
  tasks = new BotStore(database)
  files = buildStore()
  await assert.rejects(files.open(saved.id, signal), /已失效/)
  files.sweep(true)
  assert.deepEqual(readdirSync(filesPath), [])
  assert.equal(await files.get(saved.id, signal), undefined)
})
