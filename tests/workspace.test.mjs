import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ControlledHost, message, setup } from './support/controlled-host.mjs'
import { readCoreBotConfig } from '../dist/runtime/config.js'
import { requestIdFor } from '../dist/core/session-router.js'
import { registerWorkspaceReader } from '../dist/host/read-workspace.js'

function workspaceBot(t, config = {}) {
  const host = new ControlledHost()
  const titles = { w1: 'default-workspace', w2: 'dsh-chat-bot', private: 'personal-project' }
  const nativeSessions = []
  const renames = []
  host.workspaceController = { async rename({ workspaceId, title }) {
    if (Object.entries(titles).some(([id, name]) => id !== workspaceId && name === title)) {
      throw Object.assign(new Error(), { code: 'workspace/name-conflict' })
    }
    titles[workspaceId] = title
    renames.push(workspaceId)
    return { workspace: { workspaceId, title } }
  } }
  host.list = async () => ({ items: nativeSessions })
  host.workspaces.get = id => titles[id] ? { title: titles[id],
    sessionIds: [...host.creates, ...nativeSessions].filter(request => request.workspaceId === id).map(request => request.sessionId) } : undefined
  const bot = setup(t, { workspaceIds: ['w2', 'missing'], ...config }, host)
  let seq = 0
  const send = async (text, scope) => (await bot.deliver([message({ messageId: String(++seq), text, ...scope })]))[0]?.text
  return { bot, host, send, titles, renames, nativeSessions }
}

test('/ws list 列出获准工作区，rename 修改当前宿主名称并保留原绑定', async t => {
  const { send, host, bot, titles, renames } = workspaceBot(t)
  assert.equal(await send('/ws list'), await send('/ws'))
  assert.match(await send('/ws use w2'), /dsh-chat-bot/)
  await send('项目原问题')
  const session = host.prompts.at(-1).sessionId
  const delivery = { messageId: 'rename-once' }
  assert.match(await send('/ws rename QQ 联调', delivery), /QQ 联调/)
  assert.equal(titles.w2, 'QQ 联调')
  assert.match(await send('/ws list'), /当前工作区：QQ 联调/)
  for (const invalid of ['/ws rename', '/ws rename 第一行\n第二行', '/ws summary 其他', '/ws list 其他']) {
    assert.match(await send(invalid), /用法/)
  }
  assert.match(await send('/ws rename personal-project'), /已.*使用|已存在|重名/)
  assert.equal(titles.w2, 'QQ 联调')
  await send('/ws use w1')
  bot.restart()
  assert.equal(await send('/ws rename QQ 联调', delivery), undefined)
  assert.deepEqual(renames, ['w2'])
  assert.equal(titles.w1, 'default-workspace')
  assert.match(await send('/ws use dsh-chat-bot'), /可用工作区/)
  assert.match(await send('/ws use QQ 联调'), /已切换/)
  await send('接着原问题')
  assert.equal(host.prompts.at(-1).sessionId, session)
  await send('/ws rename QQ  联调')
  assert.match(await send('/ws list'), /QQ  联调 \(w2\)/)
})

test('summary 和 history 汇总所选工作区内本人的近期问答，并按身份显示 DSH 会话主题', async t => {
  const { bot, host, send, nativeSessions } = workspaceBot(t, { adminUserIds: ['bob'] })
  const bob = { chatId: 'bob', senderId: 'bob' }
  await send('默认工作区私聊')
  await send('群内讨论', { chatType: 'group', chatId: 'group' })
  await send('/ws use w2')
  assert.match(await send('/ws summary'), /暂无/)
  assert.match(await send('/ws use w2', bob), /Bot 主人/)
  await send('另一位管理员的问题', bob)
  host.onTurn = async () => ({ text: '从 npm start 启动' })
  await send('之前的会话问题')
  await send('/new')
  await send('项目如何运行')
  const topic = (sessionId, title, workspaceId = 'w2', props = {}) =>
    ({ workspaceId, sessionId, projections: { values: { title } }, updatedAt: 1, blank: false, ...props })
  nativeSessions.push(topic('desktop', '桌面会话主题'), topic('elsewhere', '其他工作区主题', 'w1'),
    topic('bot-session-foreign', '其他机器人私聊标题'), topic('empty', '空白会话标题', 'w2', { blank: true }),
    topic('child', '子代理标题', 'w2', { origin: 'subagent' }))
  bot.restart()
  const prompts = host.prompts.length
  const summary = await send('/ws summary', { messageId: 'summary-with-native' })
  assert.match(summary, /dsh-chat-bot/)
  assert.match(summary, /项目如何运行[\s\S]*从 npm start 启动[\s\S]*之前的会话问题/)
  assert.match(summary, /桌面会话主题/)
  assert.doesNotMatch(summary, /默认工作区私聊|群内讨论|另一位管理员的问题|其他工作区主题|其他机器人私聊标题|空白会话标题|子代理标题/)
  assert.equal(await send('/ws history'), summary)
  const bobSummary = await send('/ws history', bob)
  assert.match(bobSummary, /Bot 主人/)
  assert.doesNotMatch(bobSummary, /桌面会话主题|项目如何运行/)
  assert.equal(host.prompts.length, prompts)
  bot.config.ownerUserId = 'bob'
  bot.config.adminUserIds = ['alice']
  const id = requestIdFor(message({ messageId: 'summary-with-native' }))
  bot.store.setOutboxState(id, 'ready')
  assert.equal(await bot.bot.delivery.canSend(bot.store.getOutbox(id), true), false)
})

test('工作区选择授权独立于改名和摘要，群聊不能读取私聊历史或改名', async t => {
  const policy = { platform: 'qq', accountId: 'app', allowedUserIds: [], allowedGroupIds: ['group'], ownerUserId: 'alice',
    permissions: ['workspace.select'] }
  const { send, titles } = workspaceBot(t, { channels: [policy] })
  assert.match(await send('/ws list'), /dsh-chat-bot/)
  assert.match(await send('/ws rename 新项目'), /权限/)
  assert.match(await send('/ws summary'), /权限/)
  assert.equal(titles.w1, 'default-workspace')
  const group = { chatType: 'group', chatId: 'group' }
  assert.match(await send('/ws rename 不应生效', group), /私聊/)
  assert.match(await send('/ws history', group), /私聊/)
})

test('长列表可以翻到所有已登记工作区，摘要只返回最近三条，即使 DSH 标题暂时不可用', async t => {
  const { send, host, bot, titles, nativeSessions } = workspaceBot(t)
  const ids = Array.from({ length: 15 }, (_, i) => 'project-' + i)
  for (const id of ids) titles[id] = '工作区 ' + id
  bot.config.workspaceIds = ids
  const first = await send('/ws list')
  assert.match(first, /\/ws list 2/)
  const second = await send('/ws list 2')
  for (const id of ids) assert.ok((first + '\n' + second).includes('(' + id + ')'))
  assert.match(await send('/ws list 999'), /页/)
  for (const question of ['应省略的记录', '第三近的问题', '第二近的问题', '最新的问题']) await send(question)
  nativeSessions.push({ workspaceId: 'w1', sessionId: 'native' })
  host.list = async () => { throw Error('unavailable') }
  const summary = await send('/ws history')
  assert.match(summary, /最新的问题[\s\S]*第二近的问题[\s\S]*第三近的问题/)
  assert.doesNotMatch(summary, /应省略的记录/)
  assert.match(summary, /暂时无法读取 DSH 会话标题/)
})

test('升级前只保存回复正文的已完成任务仍可出现在摘要中', async t => {
  const { bot, send } = workspaceBot(t)
  const scope = { messageId: 'older-task' }
  await send('过去的提问', scope)
  const task = bot.store.getTask(requestIdFor(message(scope)))
  bot.store.saveTask({ ...task, outcome: undefined, reply: { state: 'sent', text: '过去的回答' } })
  bot.restart()
  assert.match(await send('/ws summary'), /过去的提问[\s\S]*过去的回答/)
})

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
  assert.deepEqual([...host.sessions.get(project).allowedTools].sort(), ['list_workspace_files', 'read_workspace_file', 'search_workspace_files'])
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

test('/resume 使用旧 Bot 会话的真实工作区，/new 和 /ws use 回到所选工作区', async t => {
  const { bot, host, send } = workspaceBot(t)
  await send('/ws use w2')
  await send('项目的旧问题')
  const oldProject = host.prompts.at(-1).sessionId
  await send('/ws use w1')
  await send('默认工作区的原问题')
  const oldDefault = host.prompts.at(-1).sessionId
  assert.match(await send('/resume ' + oldProject), /已切换会话/)
  bot.restart()
  await send('旧项目的接续问题')
  const resumed = host.prompts.at(-1)
  assert.equal(resumed.sessionId, oldProject)
  assert.equal(bot.store.getTask(resumed.requestId).session.route.workspaceId, 'w2')
  assert.ok((await send('/status ' + resumed.requestId)).includes(resumed.requestId.slice(-12)))
  assert.match(await send('/history current'), /dsh-chat-bot|w2/)
  assert.doesNotMatch(await send('/ws summary'), /旧项目的接续问题/)
  assert.match(await send('/new'), /新会话/)
  await send('新会话的第一个问题')
  assert.notEqual(host.prompts.at(-1).sessionId, oldDefault)
  assert.equal(host.creates.at(-1).workspaceId, 'w1')
  assert.match(await send('/resume ' + oldProject), /已切换会话/)
  await send('/ws use w1')
  await send('按当前工作区继续')
  assert.notEqual(host.prompts.at(-1).sessionId, oldProject)
  assert.equal(host.creates.at(-1).workspaceId, 'w1')
})

test('QQ 私聊在宿主重启后恢复原项目会话并重新安装工具限制', async t => {
  const { bot, host, send } = workspaceBot(t)
  await send('/ws use w2')
  await send('重启前')
  const id = host.prompts.at(-1).sessionId
  const session = host.sessions.get(id)
  const diskAgent = session.agent
  bot.restart()
  session.agent = undefined
  session.allowedTools = undefined
  let resumes = 0
  host.resolveAgent = async requested => {
    assert.equal(requested, id)
    resumes++
    session.agent = { ...diskAgent }
    return { agent: session.agent }
  }
  const state = host.state.bind(host)
  host.state = async (request, signal) => ({ ...await state(request, signal), active: !!host.agents.get(request.sessionId) })
  const previous = bot.store.getTask(host.prompts.at(-1).requestId)
  bot.store.saveTask({ ...previous, phase: 'submitted', outcome: undefined })
  const signal = AbortSignal.timeout(1000)
  assert.equal(await bot.gateway.isSessionBusy(previous.session, signal), false)
  const recovered = await bot.gateway.getTask({ workspaceId: 'w2', sessionId: id, runId: previous.requestId }, signal)
  assert.equal(recovered.state, 'completed')
  assert.equal(resumes, 0)
  assert.equal(await send('重启后的问题'), '完成')
  assert.equal(host.prompts.at(-1).sessionId, id)
  assert.deepEqual([...session.allowedTools].sort(), ['list_workspace_files', 'read_workspace_file', 'search_workspace_files'])
  assert.equal(resumes, 1)
  assert.equal(host.creates.length, 1)
  assert.equal(await send('继续'), '完成')
  assert.equal(resumes, 1)

  session.agent = undefined
  host.resolveAgent = async () => ({ error: { code: 'session/writer-held' } })
  const prompts = host.prompts.length
  assert.match(await send('宿主无法恢复时'), /会话.*由另一个 DSH 进程使用/)
  assert.equal(host.prompts.length, prompts)
  assert.equal(host.creates.length, 1)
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
  writeFileSync(join(root, '.gitignore'), 'private-notes.txt\n')
  writeFileSync(join(root, 'private-notes.txt'), 'ignored entry')
  writeFileSync(join(parent, 'other.txt'), 'other entry')
  symlinkSync(join(parent, 'other.txt'), join(root, 'linked.txt'))
  const agent = { id: 'session' }
  const task = { requestId: 'run', session: { sessionId: agent.id, route: { workspaceId: 'w2' } } }
  const tool = registerWorkspaceReader({ register: definition => definition },
    { workspaceTask: () => task }, { get: id => id === 'w2' ? { path: root } : undefined })
  const read = path => tool.execute({ path }, { agent, signal: new AbortController().signal })
  assert.match(await read('README.md'), /demo-start/)
  for (const path of ['.env', '../other.txt', 'linked.txt', 'private-notes.txt']) await assert.rejects(read(path))
})

test('微信私聊主人可使用 /ws 切换、改名、摘要与只读工具，并与 QQ 工作区选择隔离', async t => {
  const { bot, host, send } = workspaceBot(t, {
    channels: [
      { platform: 'qq', accountId: 'app', ownerUserId: 'alice', allowedUserIds: ['bob'], allowedGroupIds: ['group'] },
      { platform: 'weixin', accountId: 'wx-app', ownerUserId: 'alice', allowedUserIds: ['bob'], allowedGroupIds: [] },
    ],
  })
  const wx = (text, overrides = {}) => send(text, { platform: 'weixin', botId: 'wx-app', ...overrides })
  assert.match(await wx('/ws list'), /当前.*default-workspace/)
  assert.match(await wx('/ws use dsh-chat-bot'), /已切换.*dsh-chat-bot/)
  await wx('微信项目问题')
  const wxSession = host.prompts.at(-1).sessionId
  assert.equal(host.creates.at(-1).workspaceId, 'w2')
  assert.deepEqual([...host.sessions.get(wxSession).allowedTools].sort(),
    ['list_workspace_files', 'read_workspace_file', 'search_workspace_files'])

  // 同名用户在 QQ 仍保持默认工作区，两者互不串台
  await send('QQ 默认工作区问题')
  assert.equal(host.creates.at(-1).workspaceId, 'w1')
  assert.notEqual(host.prompts.at(-1).sessionId, wxSession)

  assert.match(await wx('/ws rename 微信联调'), /微信联调/)
  assert.match(await wx('/ws summary'), /微信联调[\s\S]*微信项目问题/)
  assert.equal(await wx('/ws history'), await wx('/ws summary'))
  assert.match(await wx('/ws use w2', { senderId: 'bob', chatId: 'bob' }), /管理员/)
  assert.match(await wx('/ws summary', { senderId: 'bob', chatId: 'bob' }), /管理员/)
  assert.ok(bot)
})
