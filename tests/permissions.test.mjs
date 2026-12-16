import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDshBot } from '../dist/runtime/create-bot.js'
import { FakeChannel, until } from './support/bot-runtime.mjs'
import { ControlledHost, deferred } from './support/controlled-host.mjs'

const file = (name, data = 'draft') => ({
  sourceId: name, name, mediaType: 'text/plain', async *open() { yield Buffer.from(data) },
})

async function setup(t, { root: existingRoot, host: existingHost, commandsConfig } = {}) {
  const root = existingRoot ?? mkdtempSync(join(tmpdir(), 'bot-permissions-'))
  const ws1 = join(root, 'ws1')
  const ws2 = join(root, 'ws2')
  if (!existingRoot) {
    mkdirSync(ws1, { recursive: true })
    mkdirSync(ws2, { recursive: true })
    t.after(() => rmSync(root, { recursive: true, force: true }))
  }
  const host = existingHost ?? new ControlledHost()
  host.sessionController = host
  if (!host.tools.register) host.tools.register = () => () => {}
  host.workspaceRegistry = {
    get: id => id === 'w1' || id === 'w2'
      ? { title: id === 'w1' ? '工作区一' : '工作区二', path: id === 'w1' ? ws1 : ws2,
        sessionIds: [...host.sessions.values()].filter(item => item.workspaceId === id).map(item => item.id) }
      : undefined,
    list: () => [
      { id: 'w1', title: '工作区一', sessionIds: [...host.sessions.values()].filter(item => item.workspaceId === 'w1').map(item => item.id) },
      { id: 'w2', title: '工作区二', sessionIds: [...host.sessions.values()].filter(item => item.workspaceId === 'w2').map(item => item.id) },
    ],
  }
  const qq = new FakeChannel('qq', 'qq-app')
  const weixin = new FakeChannel('weixin', 'wx-app')
  const controller = new AbortController()
  const running = startDshBot(
    {
      workspaceId: 'w1', workspaceIds: ['w2'], groupSessionMode: 'shared',
      dataDir: join(root, 'state'), ownerNative: true, presetId: 'standard',
      timeoutMs: 30_000, interactionTimeoutMs: 30_000, recoveryIntervalMs: 20,
      commands: commandsConfig,
    },
    [
      { platform: 'qq', accountId: 'qq-app', ownerUserId: 'alice', adminUserIds: ['carol'], allowedUserIds: ['bob'], allowedGroupIds: ['group'], publicChat: true },
      { platform: 'weixin', accountId: 'wx-app', ownerUserId: 'alice', adminUserIds: [], allowedUserIds: ['bob'], allowedGroupIds: [], publicChat: true },
    ],
    host, controller.signal, { info() {}, warn() {}, error() {} },
    { factories: { qq: () => qq, weixin: () => weixin } },
  )
  await Promise.all([qq.started.promise, weixin.started.promise])
  let seq = existingHost ? 1000 : 0
  const send = async (text, { incoming, channel = qq, ...overrides } = {}) => {
    const messageId = overrides.messageId ?? 'm-' + (++seq)
    await channel.publish({ text, messageId, ...overrides }, incoming)
    return channel.sent.find(item => item.messageId === messageId)?.text
  }
  const shutdown = async () => { controller.abort(); await running }
  t.after(shutdown)

  async function runTool(session, signal, name, args = {}) {
    const execution = { name, arguments: args, agent: session.agent, signal }
    const pre = await host.waterfall('tools/pre-execute', execution)
    if (pre && typeof pre === 'object' && pre.kind === 'deny') return { denied: true, source: 'pre', reason: pre.reason }
    const guardDenial = [...(host.toolGuards ?? []), ...(session.guards ?? [])]
      .map(check => check(execution)).find(Boolean)
    if (guardDenial) return { denied: true, source: 'guard', reason: guardDenial }
    return { denied: false }
  }

  return { root, ws1, ws2, host, qq, weixin, send, shutdown, runTool }
}

test('仅限主人私聊可使用 /permissions，普通用户、额外管理员、群聊及配置提权均被拒绝', async t => {
  const { send, qq } = await setup(t, { commandsConfig: { access: { 'owner.permissions': 'user' } } })
  assert.match(await send('/permissions', { senderId: 'bob', chatId: 'bob' }), /主人私聊/)
  assert.match(await send('/permissions bypass', { senderId: 'carol', chatId: 'carol' }), /主人私聊/)
  assert.match(await send('/permissions bypass', { chatType: 'group', chatId: 'group', senderId: 'alice' }), /主人私聊/)
  assert.match(await send('/help', { senderId: 'bob', chatId: 'bob' }), /^(?!.*\/permissions)/s)
  assert.match(await send('/help', { senderId: 'carol', chatId: 'carol' }), /^(?!.*\/permissions)/s)
  assert.match(await send('/help', { chatType: 'group', chatId: 'group' }), /^(?!.*\/permissions)/s)
  await qq.publish({ messageId: 'owner-help', text: '/help' })
  assert.match(qq.sent.at(-1).text, /\/permissions/)
  assert.match(await send('/permissions safe'), /用法：\/permissions/)
  assert.match(await send('/permissions bad'), /用法：\/permissions/)
})

test('全局默认与工作区临时覆盖在切换 /ws、/resume 与重启后正确生效', async t => {
  const first = await setup(t)
  assert.match(await first.send('/permissions'), /权限模式：strict（继承全局）[\s\S]*工作区「工作区一」：未覆盖 · 全局：strict/)
  assert.match(await first.send('/permissions global bypass'), /全局默认已设为 bypass/)
  assert.match(await first.send('/permissions strict'), /工作区「工作区一」已设为 strict（全局：bypass）/)
  assert.match(await first.send('/ws use w2'), /工作区二/)
  assert.match(await first.send('/permissions'), /权限模式：bypass（继承全局）[\s\S]*工作区「工作区二」：未覆盖 · 全局：bypass/)

  await first.host.create({ workspaceId: 'w1', sessionId: 'native-w1' })
  assert.match(await first.send('/resume native-w1'), /已切换/)
  assert.match(await first.send('/permissions'), /权限模式：strict（工作区覆盖）[\s\S]*工作区「工作区一」：strict · 全局：bypass/)
  assert.match(await first.send('/permissions global strict'), /全局默认已设为 strict（当前工作区仍覆盖为 strict/)
  assert.match(await first.send('/permissions reset'), /已清除工作区「工作区一」覆盖，恢复全局默认：strict/)
  assert.match(await first.send('/permissions bypass'), /工作区「工作区一」已设为 bypass/)
  await first.shutdown()

  const second = await setup(t, { root: first.root, host: first.host })
  assert.match(await second.send('/permissions'), /权限模式：bypass（工作区覆盖）[\s\S]*工作区「工作区一」：bypass · 全局：strict/)
})

test('strict 与 bypass 控制工具确认及宿主审批，内置附件读取与交付始终免确认', async t => {
  const { ws1, host, send, runTool } = await setup(t)
  writeFileSync(join(ws1, 'draft.md'), 'hello')
  assert.match(await send('/new'), /原生 DSH 新会话/)
  assert.match(await send('', { incoming: { incomingFiles: [file('source.md', 'content')] } }), /已保存原件/)

  // 默认 strict：read_attachment 与 present 免确认，其余工具和 approval 均需 /input 确认
  host.onTurn = async (_req, session, signal) => {
    const attachmentRes = await runTool(session, signal, 'read_attachment', { fileId: 'x' })
    const presentRes = await runTool(session, signal, 'present', { files: [] })
    const readRes = await runTool(session, signal, 'read', { file_path: join(ws1, 'draft.md') })
    return { text: JSON.stringify({ attachment: attachmentRes.denied, present: presentRes.denied, read: readRes.denied }) }
  }
  const strictPrompt = await send('strict-check')
  assert.match(strictPrompt, /原生会话请求执行工具 read[\s\S]*\/input input-[\w-]+ 确认/)
  const strictInput = strictPrompt.match(/input-[\w-]+/)[0]
  await send('/input ' + strictInput + ' 确认')
  await until(() => host.sessions.get('host-1').running === false)
  assert.match(await send('/result'), /\{"attachment":false,"present":false,"read":false\}/)

  // 切到 bypass：工具与 approval/request 均自动通过，不再弹 /input
  assert.match(await send('/permissions bypass'), /已设为 bypass/)
  host.onTurn = async (_req, session, signal) => {
    const bashRes = await runTool(session, signal, 'bash', { command: 'echo ok' })
    const writeRes = await runTool(session, signal, 'write', { file_path: join(ws1, 'out.md'), content: 'ok' })
    const approval = await host.approve(session, signal)
    return { text: JSON.stringify({ bashDenied: bashRes.denied, writeDenied: writeRes.denied, approval }) }
  }
  const bypassReply = await send('bypass-check')
  assert.deepEqual(JSON.parse(bypassReply), { bashDenied: false, writeDenied: false, approval: 'allowed-once' })
})

test('任务运行中途发送 /permissions 可动态切换，从后续工具调用立即生效', async t => {
  const { ws1, host, send, runTool, qq } = await setup(t)
  writeFileSync(join(ws1, 'doc.md'), 'content')
  assert.match(await send('/new'), /原生 DSH 新会话/)
  assert.match(await send('', { incoming: { incomingFiles: [file('doc.md')] } }), /已保存原件/)

  const step2Gate = deferred()
  const step2Done = deferred()
  const step3Gate = deferred()
  host.onTurn = async (_req, session, signal) => {
    const first = await runTool(session, signal, 'read', { file_path: join(ws1, 'doc.md') })
    await step2Gate.promise
    const second = await runTool(session, signal, 'bash', { command: 'echo ok' })
    step2Done.resolve(second)
    await step3Gate.promise
    const third = await runTool(session, signal, 'read', { file_path: join(ws1, 'doc.md') })
    return { text: JSON.stringify({ first: first.denied, second: second.denied, third: third.denied }) }
  }

  const runningTask = send('dynamic-task', { messageId: 'dyn-1' })
  await until(() => qq.sent.some(item => /原生会话请求执行工具 read/.test(item.text)))
  const firstPrompt = qq.sent.find(item => /原生会话请求执行工具 read/.test(item.text)).text
  const firstInput = firstPrompt.match(/input-[\w-]+/)[0]

  assert.match(await send('/permissions bypass'), /已设为 bypass/)
  await send('/input ' + firstInput + ' 确认')
  step2Gate.resolve()

  const secondResult = await step2Done.promise
  assert.equal(secondResult.denied, false)
  assert.equal(qq.sent.filter(item => /原生会话请求执行工具/.test(item.text)).length, 1)

  assert.match(await send('/permissions strict'), /已设为 strict/)
  step3Gate.resolve()
  await until(() => qq.sent.filter(item => /原生会话请求执行工具/.test(item.text)).length === 2)
  const thirdPrompt = qq.sent.filter(item => /原生会话请求执行工具/.test(item.text)).at(-1).text
  const thirdInput = thirdPrompt.match(/input-[\w-]+/)[0]
  await send('/input ' + thirdInput + ' 取消')

  await runningTask
  await until(() => host.sessions.get('host-1').running === false)
  const resultReply = await send('/result')
  assert.match(resultReply, /\{"first":false,"second":false,"third":true\}/)
})
