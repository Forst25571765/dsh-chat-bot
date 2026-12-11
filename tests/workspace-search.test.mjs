import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDshBot } from '../dist/runtime/create-bot.js'
import { ControlledHost } from './support/controlled-host.mjs'
import { FakeChannel } from './support/bot-runtime.mjs'

async function workspace(t, permissions) {
  const dir = mkdtempSync(join(tmpdir(), 'qq-search-'))
  const roots = { w1: join(dir, 'first'), w2: join(dir, 'second') }
  for (const root of Object.values(roots)) mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(roots.w1, 'src', 'answer.ts'), 'first project only')
  writeFileSync(join(roots.w2, 'src', 'answer.ts'), 'export const answer =\r\n  "Search.Marker 图片默认提示"\r\n')
  const host = new ControlledHost()
  host.sessionController = host
  host.workspaceRegistry = { get: id => roots[id] && { path: roots[id], title: id,
    sessionIds: host.creates.filter(item => item.workspaceId === id).map(item => item.sessionId) } }
  const tools = new Map()
  host.tools.register = (definition, options) => {
    tools.set(definition.name, { definition, options })
    return () => tools.delete(definition.name)
  }
  const qq = new FakeChannel('qq', 'app')
  const controller = new AbortController()
  const running = startDshBot({ workspaceId: 'w1', workspaceIds: ['w2'], groupSessionMode: 'shared', dataDir: join(dir, 'bot'), timeoutMs: 5000 },
    [{ ...qq.identity, ownerUserId: 'alice', allowedUserIds: ['bob'], allowedGroupIds: ['class'], permissions }],
    host, controller.signal, { info() {}, warn() {}, error() {} }, { factories: { qq: () => qq } })
  t.after(async () => { controller.abort(); await running; rmSync(dir, { recursive: true, force: true }) })
  await qq.started.promise
  let seq = 0
  async function send(text, scope = {}) {
    const messageId = String(++seq)
    await qq.publish({ text, messageId, ...scope })
    return qq.sent.find(reply => reply.messageId === messageId)?.text
  }
  async function use(name, args, scope, check) {
    host.onTurn = async (_request, session, signal) => {
      const tool = tools.get(name)
      if (!tool) return { text: '工具尚未注册' }
      const context = { agent: session.agent, signal }
      const denied = session.guards.some(guard => guard({ name, agent: session.agent }))
      if (check) return { text: await check(tool, context, denied) }
      if (denied || !tool.options.when(context) || (session.allowedTools && !session.allowedTools.includes(name))) return { text: '没有工具权限' }
      try { return { text: await tool.definition.execute(args, context) } } catch (error) { return { text: error.code } }
    }
    return send('请查当前项目', scope)
  }
  return { dir, roots, send, use }
}

test('QQ 管理员私聊从默认及切换后的工作区列目录，按文件名或正文定位并给出行号', async t => {
  const { send, use } = await workspace(t)
  assert.match(await use('search_workspace_files', { query: 'first project' }), /src\/answer\.ts:1:/)
  assert.match(await send('/ws use w2'), /已切换/)
  assert.match(await use('list_workspace_files', {}), /^src\/$/m)
  assert.match(await use('list_workspace_files', { path: './src/' }), /^src\/answer\.ts$/m)
  assert.match(await use('search_workspace_files', { mode: 'path', query: 'ANSWER.TS' }), /^src\/answer\.ts$/m)
  const match = await use('search_workspace_files', { path: 'src', query: 'search.marker' })
  assert.match(match, /src\/answer\.ts:2:.*Search\.Marker 图片默认提示/)
  assert.equal(await use('search_workspace_files', { path: 'src/answer.ts', query: '图片默认提示' }), match)
  assert.equal(await use('search_workspace_files', { path: 'src/answer.ts', mode: 'path', query: 'answer.ts' }), 'src/answer.ts')
  assert.match(await use('list_workspace_files', { path: 'src/answer.ts' }), /^WORKSPACE_/)
  assert.doesNotMatch(match, /first project/)
  assert.match(await use('search_workspace_files', { query: 'search.*marker' }), /未找到/)
})

test('目录和正文搜索沿用文件可见范围，跳过符号链接、私有配置和二进制', async t => {
  const { roots, dir, send, use } = await workspace(t)
  const root = roots.w2
  writeFileSync(join(dir, 'other.txt'), 'outside-marker')
  writeFileSync(join(root, '.env'), 'private-marker')
  writeFileSync(join(root, 'secret.key'), 'private-marker')
  writeFileSync(join(root, 'binary.dat'), Buffer.from([0, ...Buffer.from('private-marker')]))
  writeFileSync(join(root, 'big.txt'), 'private-marker'.padEnd(1024 * 1024 + 1, 'a'))
  mkdirSync(join(root, 'node_modules'))
  writeFileSync(join(root, 'node_modules', 'lib.js'), 'private-marker')
  symlinkSync(join(dir, 'other.txt'), join(root, 'alias.txt'))
  symlinkSync(dir, join(root, 'outside'), 'dir')
  await send('/ws use w2')
  const listing = await use('list_workspace_files', {})
  assert.match(listing, /src\//)
  assert.doesNotMatch(listing, /\.env|secret\.key|node_modules|alias|outside/)
  for (const query of ['private-marker', 'outside-marker']) assert.match(await use('search_workspace_files', { query }), /未找到/)
  for (const path of ['..', 'outside', '.env', 'node_modules', 'missing/child']) {
    assert.match(await use('list_workspace_files', { path }), /^WORKSPACE_/)
    assert.match(await use('search_workspace_files', { path, query: 'marker' }), /^WORKSPACE_/)
  }
})

test('工作区搜索同时检查工具可见性、调用权限和原任务身份', async t => {
  const ordinary = await workspace(t)
  const capped = await workspace(t, ['chat.submit', 'task.read'])
  async function verifyDenied(tool, context, denied) {
    const visible = tool.options.when(context)
    try { await tool.definition.execute({ query: 'answer' }, context); return 'unexpected result' }
    catch (err) { return JSON.stringify({ visible, denied, code: err.code }) }
  }
  for (const [bot, scope] of [[capped, {}], [ordinary, { senderId: 'bob', chatId: 'bob' }], [ordinary, { chatType: 'group', chatId: 'class' }]]) {
    const result = await bot.use('search_workspace_files', {}, scope, verifyDenied)
    assert.equal(result, JSON.stringify({ visible: false, denied: true, code: 'WORKSPACE_SCOPE' }))
  }
  let replay
  await ordinary.use('search_workspace_files', {}, {}, async (tool, context) => {
    replay = () => tool.definition.execute({ query: 'first project' }, { ...context, signal: new AbortController().signal })
    assert.match(await replay(), /src\/answer\.ts:1:/)
    await assert.rejects(tool.definition.execute({ query: 'answer' }, { ...context, signal: AbortSignal.abort() }), { name: 'AbortError' })
    return 'ok'
  })
  await assert.rejects(replay, { code: 'HOST_ACCESS_DENIED' })
})

test('列目录和搜索遵守项目及子目录的 gitignore，包括显式指定的搜索目录', async t => {
  const { roots, use } = await workspace(t)
  const root = roots.w1
  writeFileSync(join(root, '.gitignore'), 'private/\noutput/\n*.log\n')
  mkdirSync(join(root, 'private'))
  writeFileSync(join(root, 'private', 'draft.txt'), 'ignore-marker')
  writeFileSync(join(root, 'src', '.gitignore'), '!allowed.log\n!/output/\n')
  mkdirSync(join(root, 'src', 'output'))
  writeFileSync(join(root, 'src', 'output', 'visible.txt'), 'ignore-marker')
  writeFileSync(join(root, 'src', 'hidden.log'), 'ignore-marker')
  writeFileSync(join(root, 'src', 'allowed.log'), 'ignore-marker')
  const listing = await use('list_workspace_files', { path: 'src' })
  assert.match(listing, /allowed\.log/)
  assert.doesNotMatch(listing, /hidden\.log/)
  const hits = await use('search_workspace_files', { query: 'ignore-marker' })
  assert.match(hits, /src\/allowed\.log:1:/)
  assert.match(hits, /src\/output\/visible\.txt:1:/)
  assert.doesNotMatch(hits, /hidden\.log|draft\.txt/)
  assert.match(await use('search_workspace_files', { path: 'private', query: 'marker' }), /^WORKSPACE_/)
  assert.match(await use('search_workspace_files', { path: 'src/hidden.log', query: 'marker' }), /^WORKSPACE_/)
  assert.match(await use('search_workspace_files', { path: 'private/draft.txt', query: 'marker' }), /^WORKSPACE_/)
})

test('长目录可翻页，过多命中给出收窄提示，长代码行仍能看到命中的词', async t => {
  const { roots, use } = await workspace(t)
  for (let i = 0; i < 85; i++) {
    writeFileSync(join(roots.w1, 'src', `fixture-${String(i).padStart(3, '0')}.ts`), 'a'.repeat(600) + 'needle')
  }
  const first = await use('list_workspace_files', { path: 'src' })
  const next = /offset=(\d+)/.exec(first)
  assert.ok(next, first)
  const later = await use('list_workspace_files', { path: 'src', offset: Number(next[1]) })
  assert.doesNotMatch(later, /fixture-000\.ts/)
  assert.match(later, /fixture-\d+\.ts/)
  const search = await use('search_workspace_files', { query: 'needle' })
  assert.match(search, /fixture-000\.ts:1:.*needle/)
  assert.match(search, /缩小|收窄/)
})

test('一个文件里重复出现的词不会挤掉其他文件的命中，指定文件可查更多行', async t => {
  const { roots, use } = await workspace(t)
  writeFileSync(join(roots.w1, 'src', 'first.ts'), '共同关键词\n'.repeat(60))
  writeFileSync(join(roots.w1, 'src', 'second.ts'), '共同关键词的另一个用例')
  const broad = await use('search_workspace_files', { query: '共同关键词' })
  assert.match(broad, /src\/second\.ts:1:/)
  assert.match(broad, /缩小|收窄/)
  const narrow = await use('search_workspace_files', { path: 'src/first.ts', query: '共同关键词' })
  assert.match(narrow, /src\/first\.ts:20:/)
})
