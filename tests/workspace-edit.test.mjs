import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { startDshBot } from '../dist/runtime/create-bot.js'
import { FakeChannel, until } from './support/bot-runtime.mjs'
import { ControlledHost } from './support/controlled-host.mjs'
import { qqReplyPolicy } from '../dist/channels/qq/reply.js'

async function setup(t, { permissions, timeout = 5000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qq-edit-'))
  const root = join(dir, 'project')
  mkdirSync(root)
  const path = join(root, 'notes.txt')
  writeFileSync(path, '旧说明\n')
  const version = file => createHash('sha256').update(readFileSync(file)).digest('hex')
  const writes = []
  const fs = {
    sandboxMode: 'workspace-write',
    processPathFromHostPath: path => path, processPath: file => file.targetKey, resolve: path => ({ targetKey: realpathSync(path) }),
    contains: (base, file) => file.targetKey.startsWith(base.targetKey + sep),
    stat: file => ({ type: statSync(file.targetKey).isFile() ? 'file' : 'directory', version: version(file.targetKey) }),
    readBytes: file => readFileSync(file.targetKey),
    writeText(file, value, expected, signal, policy) {
      signal.throwIfAborted()
      assert.equal(expected.kind, 'replaceIfVersion')
      assert.ok(policy.sessionId)
      if (expected.version !== version(file.targetKey)) throw Object.assign(new Error('changed'), { code: 'FS_STALE_VERSION' })
      writeFileSync(file.targetKey, value)
      writes.push(file.targetKey)
      return { version: version(file.targetKey) }
    },
  }
  const host = new ControlledHost()
  host.sessionController = host
  host.workspaceRegistry = { get: id => ['main', 'project'].includes(id) ? { title: id, path: id === 'main' ? dir : root,
    sessionIds: host.creates.filter(item => item.workspaceId === id).map(item => item.sessionId) } : undefined }
  host.get = name => ({ fs, sandboxPolicy: { resolve: ({ session }) => ({ sessionId: session.id }) } })[name]
  host.waterfall = async (name, ...args) => name === 'fs/write-intent' ? args.at(-1)() : ControlledHost.prototype.waterfall.call(host, name, ...args)
  const registry = new Map()
  host.tools.register = (tool, options) => { registry.set(tool.name, { tool, options }); return () => registry.delete(tool.name) }
  const qq = new FakeChannel('qq', 'test')
  const controller = new AbortController()
  const running = startDshBot({ workspaceId: 'main', workspaceIds: ['project'], groupSessionMode: 'shared', dataDir: join(dir, 'state'),
    recoveryIntervalMs: 20, timeoutMs: 5000, interactionTimeoutMs: timeout }, [{ ...qq.identity, ownerUserId: 'alice', adminUserIds: ['carol'],
    allowedUserIds: ['bob'], allowedGroupIds: ['class'], permissions }], host, controller.signal, { info() {}, warn() {}, error() {} },
  { factories: { qq: () => qq } })
  t.after(async () => { controller.abort(); await running; rmSync(dir, { recursive: true, force: true }) })
  await qq.started.promise
  let seq = 0
  const args = { path: 'notes.txt', oldText: '旧说明', newText: '新说明' }
  host.onTurn = async (request, session, signal) => {
    const question = request.content.at(-1).text
    if (!question.endsWith('编辑') && !question.endsWith('检查权限')) return { text: '普通提问' }
    const { tool, options } = registry.get('edit_workspace_file')
    const ctx = { agent: session.agent, signal }
    const denied = session.guards.some(check => check({ agent: session.agent, name: tool.name }))
    if (question.endsWith('检查权限')) {
      try { await tool.execute(args, ctx); return { text: '意外获得编辑权限' } }
      catch { return { text: JSON.stringify({ visible: options.when(ctx), denied }) } }
    }
    assert.ok(options.when(ctx) && session.allowedTools.includes(tool.name) && !denied)
    try { return { text: await tool.execute(args, ctx) } } catch (error) { return { text: error.message } }
  }
  async function send(text, scope = {}) {
    const messageId = String(++seq)
    await qq.publish({ text, messageId, ...scope })
    return qq.sent.find(reply => reply.messageId === (scope.messageId ?? messageId))?.text
  }
  await send('/ws use project')
  return { dir, root, path, host, qq, args, writes, send }
}

test('原 QQ 私聊确认后调用 DSH 版本保护写入，取消与重复投递不会写入', async t => {
  const { path, qq, send, writes, args } = await setup(t)
  const original = '\uFEFF开头\r\n旧说明\r\n保留\n'
  writeFileSync(path, original)
  assert.match(await send('编辑'), /notes\.txt 第 2 行\n- 旧说明\n\+ 新说明/)
  assert.equal(readFileSync(path, 'utf8'), original)
  assert.match(await send('确认', { senderId: 'carol', chatId: 'carol' }), /普通提问/)
  assert.equal(writes.length, 0)
  assert.match(await send('取消'), /回答已提交|取消/)
  await until(() => qq.sent.some(reply => reply.text.includes('已取消修改')))
  assert.equal(writes.length, 0)
  assert.match(await send('编辑'), /回复「确认」/)
  await send('确认', { messageId: 'once' })
  await until(() => writes.length === 1)
  assert.equal(readFileSync(path, 'utf8'), original.replace('旧说明', '新说明'))
  await send('确认', { messageId: 'once' })
  assert.equal(writes.length, 1)
  args.oldText = ''
  args.newText = '空文件的第一行\n'
  writeFileSync(path, '')
  assert.match(await send('编辑'), /空文件的第一行/)
  await send('确认')
  await until(() => writes.length === 2)
  assert.equal(readFileSync(path, 'utf8'), '空文件的第一行\n')
})

test('预览后文件变化、过期及越界目标均不会执行替换', async t => {
  const { dir, root, path, args, qq, send, writes } = await setup(t, { timeout: 350 })
  assert.match(await send('编辑'), /旧说明/)
  writeFileSync(path, '桌面修改\n旧说明\n')
  await send('确认')
  await until(() => qq.sent.some(item => item.text.includes('发生变化')))
  assert.equal(readFileSync(path, 'utf8'), '桌面修改\n旧说明\n')
  assert.match(await send('编辑'), /回复「确认」/)
  await until(() => qq.sent.some(item => item.text.includes('过期或取消')))
  await send('确认')
  writeFileSync(join(root, '.gitignore'), 'local.txt\n')
  writeFileSync(join(root, 'local.txt'), '旧说明')
  writeFileSync(join(dir, 'other.txt'), '旧说明')
  symlinkSync(join(dir, 'other.txt'), join(root, 'link.txt'))
  for (const name of ['local.txt', '../other.txt', 'link.txt', '.git/config']) {
    args.path = name
    assert.doesNotMatch(await send('编辑'), /回复「确认」/)
  }
  assert.equal(writes.length, 0)
})

test('私聊排版保留修改确认以及 /result 和 /status 中的逐字差异', async t => {
  const { path, qq, send, args } = await setup(t)
  qq.replyPolicy = qqReplyPolicy()
  args.oldText = '## **旧标题**'
  args.newText = '## **新标题**\n| A | B |\n|---|---|\n| a | b |'
  writeFileSync(path, args.oldText)
  const preview = '- ## **旧标题**\n+ ## **新标题**\n+ | A | B |\n+ |---|---|\n+ | a | b |'
  for (const prompt of ['编辑', '/result', '/status']) {
    assert.ok((await send(prompt)).includes(preview), prompt)
  }
  await send('取消')
  assert.equal(readFileSync(path, 'utf8'), args.oldText)
})

test('群聊、普通用户、额外管理员和只有查阅权限的主人均不能执行工作区编辑', async t => {
  const { send } = await setup(t)
  const capped = await setup(t, { permissions: ['workspace.select', 'chat.submit', 'interaction.answer', 'task.read'] })
  const denied = '{"visible":false,"denied":true}'
  assert.equal(await send('检查权限', { chatType: 'group', chatId: 'class' }), denied)
  assert.equal(await send('检查权限', { senderId: 'bob', chatId: 'bob' }), denied)
  assert.equal(await send('检查权限', { senderId: 'carol', chatId: 'carol' }), denied)
  assert.equal(await capped.send('检查权限'), denied)
})

test('确认只对应当前私聊选定的工作区，全长预览不能展示或原文不唯一时不发起确认', async t => {
  const { path, args, writes, send } = await setup(t)
  assert.match(await send('编辑'), /回复「确认」/)
  assert.match(await send('/ws use main'), /已切换/)
  assert.match(await send('确认'), /普通提问/)
  assert.equal(writes.length, 0)
  await send('/ws use project')
  assert.match(await send('取消'), /取消/)
  writeFileSync(path, '旧说明\n旧说明\n')
  assert.match(await send('编辑'), /唯一匹配/)
  const original = { ...args }
  writeFileSync(path, '哈哈哈\n')
  args.oldText = '哈哈'
  assert.match(await send('编辑'), /唯一匹配/)
  Object.assign(args, original)
  writeFileSync(path, '旧说明\n')
  args.newText = '太长'.repeat(600)
  assert.match(await send('编辑'), /过长|缩小/)
  assert.equal(writes.length, 0)
})
