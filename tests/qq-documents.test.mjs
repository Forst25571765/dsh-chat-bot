import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { dispatchEvent } from '@tencent-connect/qqbot-nodejs/protocol'
import { QqAdapter } from '../dist/channels/qq/index.js'
import { startDshBot } from '../dist/runtime/create-bot.js'
import { ControlledHost, deferred } from './support/controlled-host.mjs'

const documents = {
  'notes.doc': readFileSync(new URL('./fixtures/qq-document.doc', import.meta.url)),
  'notes.docx': readFileSync(new URL('./fixtures/qq-document.docx', import.meta.url)),
  'memo.TXT': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('课程预算是八百元', 'utf16le')]),
  'plan.md': Buffer.from('# 交付计划\n周五演示'),
}
const qqUrl = name => 'multimedia.nt.qq.com.cn/download/' + name + '?token=private-test-ticket'
const file = (name, overrides = {}) => ({ filename: name, content_type: 'application/octet-stream', url: qqUrl(name), ...overrides })

async function setup(t, files = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'qq-documents-'))
  const host = new ControlledHost()
  host.sessionController = host
  host.workspaceRegistry = host.workspaces
  const tools = new Map()
  host.tools.register = definition => { tools.set(definition.name, definition); return () => tools.delete(definition.name) }
  const started = deferred()
  const client = new EventEmitter()
  const sent = []
  const calls = []
  const logs = []
  const log = { info: v => logs.push(v), warn: v => logs.push(v), error: v => logs.push(v) }
  client.start = async signal => { client.emit('ready'); started.resolve(); await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })) }
  client.sendText = async (target, text) => { sent.push({ target, text }) }
  const controller = new AbortController()
  const running = startDshBot({ workspaceId: 'w1', groupSessionMode: 'shared', dataDir, timeoutMs: 10_000, files },
    [{ platform: 'qq', accountId: 'qq-app', ownerUserId: 'alice', allowedUserIds: [], allowedGroupIds: ['class'] }],
    host, controller.signal, log, { factories: { qq: () => new QqAdapter('qq-app', client, log) } })
  t.after(async () => { controller.abort(); await running; rmSync(dataDir, { recursive: true, force: true }) })
  await started.promise
  const fetch = t.mock.method(globalThis, 'fetch', async (value, options) => {
    const url = new URL(value)
    calls.push(url.href)
    assert.equal(options.redirect, 'manual')
    const name = url.pathname.split('/').at(-1)
    return new Response(documents[name] ?? 'sample', { status: 200 })
  })
  const modelInputs = []
  host.onTurn = async (request, session) => {
    modelInputs.push(request.content.at(-1).text)
    const manifest = request.content.find(block => block.text.includes('本轮附件清单'))
    if (!manifest) return { text: '没有读到附件' }
    assert.deepEqual(session.allowedTools, ['read_attachment'])
    const descriptors = JSON.parse(manifest.text.split('\n').at(-1))
    const answers = []
    for (const descriptor of descriptors) {
      try {
        answers.push(await tools.get('read_attachment').execute({ fileId: descriptor.id }, { agent: session.agent, signal: controller.signal }))
      } catch (error) { answers.push(error.message) }
    }
    return { text: answers.join('\n') }
  }
  let seq = 0
  async function send(attachments, content = '', options = {}) {
    const id = options.id ?? String(++seq)
    const sender = options.sender ?? 'alice'
    const group = options.type?.startsWith('GROUP_')
    const target = { scope: group ? 'group' : 'c2c', targetId: group ? 'class' : sender, msgId: id }
    const raw = { id, timestamp: new Date().toISOString(), content, attachments, ...options.event,
      ...(group ? { author: { member_openid: sender }, group_openid: 'class' } : { author: { user_openid: sender } }) }
    const event = dispatchEvent(options.type ?? 'C2C_MESSAGE_CREATE', raw, 'qq-app')
    const before = sent.length
    await Promise.all(client.listeners('message').map(listener => listener({}, { ...event.msg, replyTarget: target })))
    return sent.slice(before).find(reply => reply.target.msgId === id)?.text
  }
  return { send, host, calls, logs, fetch, modelInputs }
}

test('QQ 私聊和群 @ 把新版和旧版 Word、TXT、Markdown 的实际正文交给附件工具', async t => {
  const { send, host, calls, modelInputs, logs } = await setup(t)
  assert.match(await send([file('notes.docx')], '', { id: 'word' }), /课程验收代号是青竹四七/)
  assert.match(modelInputs[0], /总结|概括/)
  assert.match(await send([file('notes.doc')], '找验收代号', { type: 'GROUP_AT_MESSAGE_CREATE' }), /课程验收代号是青竹四七/)
  assert.match(modelInputs[1], /找验收代号/)
  assert.match(await send([file('plan.md')], '<@!qq-app>', { type: 'GROUP_AT_MESSAGE_CREATE' }), /周五演示/)
  assert.match(modelInputs[2], /总结|概括/)
  assert.match(await send([file('memo.TXT'), file('plan.md')], '列出预算和时间'), /课程预算是八百元[\s\S]*周五演示/)
  assert.equal(await send([file('notes.docx')], '', { id: 'word' }), undefined)
  assert.equal(await send([file('notes.doc')], '', { type: 'GROUP_MESSAGE_CREATE' }), undefined)
  assert.equal(calls.length, 5)
  assert.equal(host.prompts.length, 4)
  assert.doesNotMatch(JSON.stringify([logs, host.prompts]), /private-test-ticket|multimedia\.nt/)
})

test('QQ 文档在授权、数量、声明大小和命令检查后下载，失败不提交残缺的任务', async t => {
  const { send, calls, host, fetch } = await setup(t, { maxFiles: 2, maxFileBytes: 100, maxTotalBytes: 120 })
  assert.match(await send([file('memo.TXT')], 'read', { sender: 'stranger' }), /尚未获准/)
  assert.match(await send([file('memo.TXT')], '/status'), /系统命令/)
  assert.match(await send([file('memo.TXT'), file('plan.md'), file('x.md')]), /数量/)
  assert.match(await send([file('memo.TXT', { size: 80 }), file('plan.md', { size: 80 })]), /总大小|总.*预算/)
  assert.match(await send([file('image.png')]), /Word|文档/)
  assert.match(await send([file('plan.md', { url: 'https://example.org/file' })]), /附件.*地址|下载地址/)
  assert.deepEqual(calls, [])
  fetch.mock.mockImplementation(async () => new Response(Buffer.alloc(90)))
  assert.match(await send([file('memo.TXT'), file('plan.md')]), /预算|总大小/)
  fetch.mock.mockImplementation(async () => new Response(null, { status: 302, headers: { location: 'https://example.org/file' } }))
  assert.match(await send([file('plan.md')]), /附件.*地址|下载地址/)
  fetch.mock.mockImplementation(async () => new Response(null, { status: 410 }))
  assert.match(await send([file('plan.md')]), /下载|重发|重新发送/)
  assert.equal(host.prompts.length, 0)
})

test('QQ 能读取旧编码的中文 TXT，并给损坏的 Word 返回明确提示', async t => {
  const { send, fetch } = await setup(t)
  fetch.mock.mockImplementation(async () => new Response(Buffer.from([0xd6, 0xd0, 0xce, 0xc4])))
  assert.match(await send([file('旧编码.txt')]), /中文/)
  fetch.mock.mockImplementation(async () => new Response(Buffer.from('incomplete Word document')))
  assert.match(await send([file('broken.docx')]), /Word.*损坏或受密码保护/)
})

test('文件和提问分开发送时，群 @ 和私聊只读取 QQ 随本条回复传来的指定原件', async t => {
  const { send, calls, modelInputs } = await setup(t)
  const original = { msg_idx: 'original', attachments: [file('notes.docx')] }
  const other = { msg_idx: 'other', attachments: [file('memo.TXT')] }
  const reply = { message_type: 103, msg_elements: [original, other] }
  const group = { type: 'GROUP_AT_MESSAGE_CREATE', event: reply }
  assert.match(await send([], '<@!qq-app> 只说验收代号', group), /课程验收代号是青竹四七/)
  assert.match(modelInputs[0], /只说验收代号/)
  assert.match(await send([], '读文件', { event: reply }), /课程验收代号是青竹四七/)
  assert.equal(await send([], '读文件', { type: 'GROUP_MESSAGE_CREATE', event: reply }), undefined)
  // QQ 也可通过 message_scene 指定引用序号。普通元素或不相符的引用不能变成附件。
  const byIndex = { msg_elements: [other, original], message_scene: { ext: ['ref_msg_idx=original'] } }
  assert.match(await send([], '读指定文件', { ...group, event: byIndex }), /课程验收代号是青竹四七/)
  assert.match(await send([], '普通提问', { ...group, event: { msg_elements: [original] } }), /没有读到附件/)
  const noMatch = { ...byIndex, message_scene: { ext: ['ref_msg_idx=missing'] } }
  assert.match(await send([], '普通提问', { ...group, event: noMatch }), /没有读到附件/)
  assert.equal(calls.length, 3)
  assert.ok(calls.every(url => new URL(url).pathname.endsWith('notes.docx')))
})
