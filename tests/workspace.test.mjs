import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ControlledHost, message, setup } from './support/controlled-host.mjs'
import { readCoreBotConfig } from '../dist/runtime/config.js'
import { requestIdFor } from '../dist/core/session-router.js'
import { registerWorkspaceReader } from '../dist/host/read-workspace.js'

function workspaceBot(t) {
  const host = new ControlledHost()
  const titles = { w1: 'default-workspace', w2: 'dsh-chat-bot', private: 'personal-project' }
  host.workspaces.get = id => titles[id] ? { title: titles[id],
    sessionIds: host.creates.filter(request => request.workspaceId === id).map(request => request.sessionId) } : undefined
  const bot = setup(t, { workspaceIds: ['w2', 'missing'] }, host)
  let seq = 0
  const send = async (text, scope) => (await bot.deliver([message({ messageId: String(++seq), text, ...scope })]))[0]?.text
  return { bot, host, send }
}

test('私聊只列出可用工作区，切换后使用所选项目并在重启后续接会话', async t => {
  const { bot, host, send } = workspaceBot(t)
  const list = await send('/ws')
  assert.match(list, /当前.*default-workspace/)
  assert.match(list, /dsh-chat-bot/)
  assert.doesNotMatch(list, /personal-project|missing/)
  await send('第一个问题')
  const original = host.prompts.at(-1).sessionId
  const change = { messageId: 'switch-project' }
  assert.match(await send('/ws use dsh-chat-bot', change), /已切换.*dsh-chat-bot/)
  assert.match(await send('/ws'), /当前.*dsh-chat-bot/)
  await send('项目怎么启动')
  const project = host.prompts.at(-1).sessionId
  assert.equal(host.creates.at(-1).workspaceId, 'w2')
  assert.notEqual(project, original)
  assert.deepEqual(host.sessions.get(project).allowedTools, ['read_workspace_file'])
  bot.restart()
  await send('继续上个问题')
  assert.equal(host.prompts.at(-1).sessionId, project)
  await send('/ws use w1')
  assert.equal(await send('/ws use dsh-chat-bot', change), undefined)
  await send('继续默认工作区')
  assert.equal(host.prompts.at(-1).sessionId, original)
})

test('私聊选择不外溢到群或其他人，拒绝未授权项目并隔离记忆', async t => {
  const { host, send } = workspaceBot(t)
  await send('/remember 旧工作区专用资料')
  assert.match(await send('/ws use w2'), /已切换/)
  assert.doesNotMatch(await send('/memory'), /旧工作区专用资料/)
  assert.match(await send('/ws use private'), /可用工作区/)
  assert.match(await send('/ws'), /当前.*dsh-chat-bot/)
  const group = { chatType: 'group', chatId: 'group' }
  assert.doesNotMatch(await send('/ws', group), /dsh-chat-bot|personal-project/)
  await send('群里的问题', group)
  assert.equal(host.creates.at(-1).workspaceId, 'w1')
  const other = { chatId: 'bob', senderId: 'bob' }
  assert.doesNotMatch(await send('/ws use w2', other), /已切换|dsh-chat-bot/)
  await send('其他人的问题', other)
  assert.equal(host.creates.at(-1).workspaceId, 'w1')
})

test('解析部署的额外工作区，拒绝通配符', () => {
  assert.deepEqual(readCoreBotConfig({ CHAT_BOT_WORKSPACE_ID: 'w1', CHAT_BOT_WORKSPACE_IDS: 'w2, w2 w3' }).workspaceIds, ['w2', 'w3'])
  assert.throws(() => readCoreBotConfig({ CHAT_BOT_WORKSPACE_ID: 'w1', CHAT_BOT_WORKSPACE_IDS: '*' }))
})

test('群聊的帮助和已降权的私聊均不会展示工作区命令或恢复旧列表', async t => {
  const context = setup(t, { commands: { access: { 'workspace.select': 'user', help: 'user' } } })
  const list = message({ text: '/ws', messageId: 'list' })
  await context.deliver([list])
  const group = message({ chatId: 'group', chatType: 'group', text: '/help', messageId: 'group-help' })
  assert.doesNotMatch((await context.deliver([group]))[0].text, /\/ws\b/)
  context.config.ownerUserId = 'bob'
  const help = message({ text: '/help', messageId: 'private-help' })
  assert.doesNotMatch((await context.deliver([help]))[0].text, /\/ws\b/)
  const id = requestIdFor(list)
  context.store.setOutboxState(id, 'ready')
  assert.equal(await context.bot.delivery.canSend(context.store.getOutbox(id), true), false)
  assert.equal(context.store.getOutbox(id).state, 'blocked')
})

test('工作区工具从登记目录读取文本，保护本机配置和指向目录外的链接', async t => {
  const parent = mkdtempSync(join(tmpdir(), 'qq-project-files-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const root = join(parent, 'project')
  mkdirSync(root)
  writeFileSync(join(root, 'README.md'), '开发入口是 demo-start')
  writeFileSync(join(root, '.env'), 'local entry')
  writeFileSync(join(parent, 'other.txt'), 'other entry')
  symlinkSync(join(parent, 'other.txt'), join(root, 'linked.txt'))
  const agent = { id: 'session' }
  const task = { requestId: 'run', session: { sessionId: agent.id, route: { workspaceId: 'w2' } } }
  const tool = registerWorkspaceReader({ register: definition => definition },
    { workspaceTask: () => task }, { get: id => id === 'w2' ? { path: root } : undefined })
  const read = path => tool.execute({ path }, { agent, signal: new AbortController().signal })
  assert.match(await read('README.md'), /demo-start/)
  for (const path of ['.env', '../other.txt', 'linked.txt']) await assert.rejects(read(path))
})
