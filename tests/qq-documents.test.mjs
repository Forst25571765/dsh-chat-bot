import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  'sample.png': readFileSync(new URL('./fixtures/qq-vision.png', import.meta.url)),
  'budget.cpp': Buffer.from('int budget() { return 800; }'),
  'archive.zip': Buffer.from([0x50, 0x4b, 3, 4, 0, 0xff]),
}
const qqUrl = name => 'multimedia.nt.qq.com.cn/download/' + name + '?token=private-test-ticket'
const file = (name, overrides = {}) => ({ filename: name, content_type: 'application/octet-stream', url: qqUrl(name), ...overrides })

async function setup(t, files = {}, { workspaceIds, channel, timeoutMs = 10_000 } = {}) {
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
  const running = startDshBot({ workspaceId: 'w1', workspaceIds, groupSessionMode: 'shared', dataDir, timeoutMs, files },
    [{ platform: 'qq', accountId: 'qq-app', ownerUserId: 'alice', allowedUserIds: [], allowedGroupIds: ['class'], ...channel }],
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
    const groupId = options.chatId ?? 'class'
    const target = { scope: group ? 'group' : 'c2c', targetId: group ? groupId : sender, msgId: id }
    const raw = { id, timestamp: new Date().toISOString(), content, attachments, ...options.event,
      ...(group ? { author: { member_openid: sender }, group_openid: groupId } : { author: { user_openid: sender } }) }
    const event = dispatchEvent(options.type ?? 'C2C_MESSAGE_CREATE', raw, 'qq-app')
    const before = sent.length
    await Promise.all(client.listeners('message').map(listener => listener({}, { ...event.msg, replyTarget: target })))
    return sent.slice(before).find(reply => reply.target.msgId === id)?.text
  }
  return { send, host, calls, logs, fetch, modelInputs, tools, dataDir }
}

test('QQ 群普通消息先去掉开头的机器人 @ 标记再解析命令，保留其他人的提及和私聊原文', async t => {
  const { send, host } = await setup(t)
  const group = { type: 'GROUP_AT_MESSAGE_CREATE' }
  host.onTurn = async request => ({ text: request.content.at(-1).text })
  assert.match(await send([], '<@!qq-app> 帮我提醒 <@bob>', group), /\n帮我提醒 <@bob>$/)
  assert.match(await send([], '<@!qq-app> /status', group), /已完成/)
  assert.match(await send([], '<@qq-app>/stop', group), /已完成/)
  assert.match(await send([], '<@!bot-member> /new', {
    ...group, event: { mentions: [{ is_you: true, member_openid: 'bot-member' }] },
  }), /新会话/)
  assert.equal(host.prompts.length, 1)
  assert.match(await send([], '<@bob> /new', group), /<@bob> \/new$/)
  assert.equal(await send([], '<@!qq-app> /new'), '<@!qq-app> /new')
})

test('切换工作区后，任务命令按当前工作区筛选附件，短 ID 和完整 ID 也不能跨区', async t => {
  const { send, host } = await setup(t, {}, { workspaceIds: ['w2'] })
  await host.create({ workspaceId: 'w2', sessionId: 'desktop-w2' })
  host.onTurn = async (_, session) => ({ text: session.workspaceId + ' 的回答' })
  await send([], '默认工作区任务')
  const first = host.prompts.at(-1).requestId.slice(-12)
  assert.match(await send([], '/ws use w2'), /已切换/)
  assert.match(await send([file('plan.md')], '总结文件'), /w2 的回答/)
  const second = host.prompts.at(-1).requestId
  assert.match(await send([], '/ws use w1'), /已切换/)
  assert.ok((await send([], '/status')).includes(first))
  assert.match(await send([], '/result'), /w1 的回答/)
  for (const id of [second.slice(-12), second]) {
    for (const command of ['/status', '/result', '/stop']) {
      assert.match(await send([], command + ' ' + id), /没有找到你/)
    }
  }
  assert.match(await send([], '/ws use w2'), /已切换/)
  assert.match(await send([], '/result ' + second), /w2 的回答/)
})

test('当前工作区没有任务时，/stop 不会取消其他工作区仍在运行的附件任务', async t => {
  const { send, host } = await setup(t, {}, { workspaceIds: ['w2'], timeoutMs: 1000 })
  await host.create({ workspaceId: 'w2', sessionId: 'desktop-w2' })
  const gate = deferred()
  t.after(() => gate.resolve({ text: '完成' }))
  host.onTurn = () => gate.promise
  assert.match(await send([], '/ws use w2'), /已切换/)
  assert.match(await send([file('plan.md')], '总结文件'), /超时/)
  assert.match(await send([], '/ws use w1'), /已切换/)
  assert.match(await send([], '/stop'), /没有找到你/)
  assert.equal(host.cancellations.length, 0)
  assert.match(await send([], '/ws use w2'), /已切换/)
  assert.match(await send([], '/stop'), /已请求停止/)
  assert.equal(host.cancellations.length, 1)
})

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

test('QQ 私聊图片使用附件会话，引用时复用原文件并回答本条问题', async t => {
  const { send, host, calls, logs } = await setup(t, {}, { channel: { allowedUserIds: ['bob'] } })
  const image = file('sample.png', { filename: undefined, content_type: 'image/png' })
  host.onTurn = async request => {
    const block = request.content.find(part => part.text?.includes('本轮附件清单'))
    const [picture] = JSON.parse(block.text.split('\n').at(-1))
    assert.equal(picture.mediaType, 'image/png')
    assert.equal(picture.sizeBytes, documents['sample.png'].length)
    return { text: '已收到图片附件' }
  }
  assert.match(await send([image], '', { sender: 'bob', id: 'photo', event: { message_scene: { ext: ['msg_idx=original'] } } }), /已收到图片附件/)
  const first = host.prompts.at(-1)
  assert.match(first.content.at(-1).text, /中文/)
  assert.match(first.content.at(-1).text, /图片/)
  assert.match(first.content.at(-1).text, /文字|报错/)
  assert.doesNotMatch(first.content.at(-1).text, /文档/)
  const original = { msg_idx: 'original', attachments: [file('sample.png')] }
  const other = { msg_idx: 'other', attachments: [file('plan.md')] }
  const event = { msg_elements: [other, original], message_scene: { ext: ['ref_msg_idx=original'] } }
  assert.match(await send([], '右边是什么形状？', { sender: 'bob', event }), /已收到图片附件/)
  const quoted = host.prompts.at(-1)
  assert.equal(quoted.sessionId, first.sessionId)
  assert.equal(quoted.content.at(-1).text, '右边是什么形状？')
  assert.ok(calls.every(url => new URL(url).pathname.endsWith('sample.png')))
  assert.doesNotMatch(JSON.stringify([logs, quoted.content]), /private-test-ticket|multimedia\.nt/)
  assert.equal(await send([image], '', { sender: 'bob', id: 'photo', event: { message_scene: { ext: ['msg_idx=original'] } } }), undefined)
  assert.equal(calls.length, 1)
})

test('私聊图片和文档同发给模型，文档仍通过授权工具读取', async t => {
  const { send, host, tools } = await setup(t)
  host.onTurn = async (request, session, signal) => {
    const manifest = request.content.find(block => block.type === 'text' && block.text.includes('本轮附件清单'))
    const files = JSON.parse(manifest.text.split('\n').at(-1))
    assert.deepEqual(files.map(file => file.name), ['sample.png', 'plan.md'])
    const excerpt = await tools.get('read_attachment').execute({ fileId: files[1].id }, { agent: session.agent, signal })
    return { text: excerpt }
  }
  assert.match(await send([file('sample.png'), file('plan.md')]), /周五演示/)
  assert.match(host.prompts.at(-1).content.at(-1).text, /图片.*文档/u)
})

test('QQ 接收获准群聊的图片引用，未授权私聊无法下载', async t => {
  const { send, calls, host } = await setup(t)
  const picture = file('sample.png')
  assert.match(await send([picture], '', { sender: 'stranger' }), /尚未获准/)
  assert.equal(calls.length, 0)
  host.onTurn = async request => {
    assert.match(request.content[1].text, /"mediaType":"image\/png"/)
    return { text: '已收到群图片附件' }
  }
  const event = { message_type: 103, msg_elements: [{ msg_idx: 'photo', attachments: [picture] }] }
  assert.match(await send([], '读图', { type: 'GROUP_AT_MESSAGE_CREATE', event }), /已收到群图片附件/)
  assert.equal(calls.length, 1)
  assert.equal(host.prompts.length, 1)
})

test('QQ 图片被宿主明确拒绝时返回原因，失败任务结束并可取回结果', async t => {
  const { send, host } = await setup(t)
  let reason = 'MODEL_DOES_NOT_SUPPORT_IMAGES'
  host.prompt = async () => { throw Object.assign(new Error('internal detail'), {
    code: 'session/attachment-invalid', details: { reason },
  }) }
  assert.match(await send([file('sample.png')]), /模型.*图片/)
  assert.match(await send([], '/status'), /失败/)
  assert.match(await send([], '/result'), /模型.*图片/)
  reason = 'INVALID_IMAGE'
  assert.match(await send([file('sample.png')], '看看'), /图片.*损坏|图片.*格式/)
})

test('QQ 能读取旧编码的中文 TXT，并给损坏的 Word 返回明确提示', async t => {
  const { send, fetch } = await setup(t)
  fetch.mock.mockImplementation(async () => new Response(Buffer.from([0xd6, 0xd0, 0xce, 0xc4])))
  assert.match(await send([file('旧编码.txt')]), /中文/)
  fetch.mock.mockImplementation(async () => new Response(Buffer.from('incomplete Word document')))
  assert.match(await send([file('broken.docx')]), /Word.*损坏或受密码保护/)
})

test('QQ 将声明为普通文本的 .md 继续按 Markdown 文件策略接收', async t => {
  const { send } = await setup(t, { allowedMediaTypes: ['text/markdown'] })
  assert.match(await send([file('plan.md', { content_type: 'text/plain' })]), /周五演示/)
})

test('引用文档的私聊和群聊都只开放附件读取，主人可在普通私聊单独读取项目', async t => {
  const { host, send, tools, dataDir } = await setup(t, {}, { workspaceIds: ['w2'], channel: { allowedUserIds: ['bob'] } })
  for (const id of ['w1', 'w2']) {
    mkdirSync(join(dataDir, id))
    writeFileSync(join(dataDir, id, 'README.md'), 'README marker ' + id)
  }
  host.workspaces.get = id => ['w1', 'w2'].includes(id) ? { title: id, path: join(dataDir, id),
    sessionIds: host.creates.filter(request => request.workspaceId === id).map(request => request.sessionId) } : undefined
  const check = []
  host.onTurn = async (request, session, signal) => {
    const agent = session.agent
    const guard = name => session.guards[0]({ name, agent })
    const manifest = request.content.find(b => b.text?.includes('本轮附件清单'))
    if (!manifest) return { text: await tools.get('read_workspace_file').execute({ path: 'README.md' }, { agent, signal }) }
    const [doc] = JSON.parse(manifest.text.split('\n').at(-1))
    const attachment = await tools.get('read_attachment').execute({ fileId: doc.id }, { agent, signal })
    let project
    try { project = await tools.get('read_workspace_file').execute({ path: 'README.md' }, { agent, signal }) }
    catch (error) { project = error.code }
    check.push({ allowed: [...session.allowedTools].sort(), projectDenied: !!guard('read_workspace_file'),
      operationDenied: !!guard('bash'), project, attachment })
    return { text: '检查完成' }
  }
  const quote = { message_type: 103, msg_elements: [{ msg_idx: 'doc', attachments: [file('plan.md')] }] }
  await send([], '请对照验收要求', { event: quote })
  assert.match(await send([], '/ws use w2'), /已切换/)
  assert.match(await send([], '读当前项目'), /README marker w2/)
  await send([], '请对照验收要求', { event: quote })
  await send([], '群里的问题', { type: 'GROUP_AT_MESSAGE_CREATE', event: quote })
  await send([], '普通用户的问题', { sender: 'bob', event: quote })
  assert.equal(check.length, 4)
  assert.ok(check.every(r => r.allowed.length === 1 && r.allowed[0] === 'read_attachment'
    && r.project === 'WORKSPACE_SCOPE' && r.projectDenied))
  assert.ok(check.every(r => r.operationDenied && r.attachment.includes('周五演示')))
})

test('渠道收紧工作区权限后，QQ 管理员私聊仍可读取获准附件', async t => {
  const { host, send } = await setup(t, {}, { channel: { permissions: ['chat.submit', 'file.read', 'file.write'] } })
  await send([file('plan.md')], '读文档')
  const session = host.sessions.get(host.prompts.at(-1).sessionId)
  assert.deepEqual(session.allowedTools, ['read_attachment'])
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
  assert.equal(calls.length, 2)
  assert.ok(calls.every(url => new URL(url).pathname.endsWith('notes.docx')))
})

test('同群成员引用原附件共用会话和问答，另一个群的同号引用隔离', async t => {
  const { send, calls, host, modelInputs } = await setup(t, {}, { channel: { allowedGroupIds: ['class', 'other'], allowedUserIds: ['bob'] } })
  const read = host.onTurn
  host.onTurn = async (request, session, signal) => {
    if (request.content.at(-1).text.endsWith('刚才那个数字怎么算的')) {
      assert.ok(session.events.some(event => event.data.message?.content?.[0]?.text.includes('return 800;')))
    }
    return read(request, session, signal)
  }
  const group = { type: 'GROUP_AT_MESSAGE_CREATE' }
  assert.match(await send([file('budget.cpp'), file('archive.zip')], '预算是多少', {
    ...group, event: { message_scene: { ext: ['msg_idx=budget'] } },
  }), /return 800;[\s\S]*无法从此附件提取文字/)
  const initial = host.prompts.at(-1)
  const event = { message_scene: { ext: ['ref_msg_idx=budget'] } }
  assert.match(await send([], '<@!qq-app> 刚才那个数字怎么算的', { ...group, sender: 'bob', event }), /return 800;/)
  assert.equal(host.prompts.at(-1).sessionId, initial.sessionId)
  assert.match(modelInputs.at(-1), /发送者标识："bob"\n刚才那个数字怎么算的/)
  assert.match(await send([], '另一个群的问题', { ...group, chatId: 'other', sender: 'bob', event }), /没有读到附件/)
  assert.notEqual(host.prompts.at(-1).sessionId, initial.sessionId)
  assert.equal(calls.length, 2)
  assert.match(await send([file('plan.md')], '改问新上传的文件', { ...group, sender: 'bob', event }), /周五演示/)
  assert.notEqual(host.prompts.at(-1).sessionId, initial.sessionId)
  assert.equal(calls.length, 3)
})
