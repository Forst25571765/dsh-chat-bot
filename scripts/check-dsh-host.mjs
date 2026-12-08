import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

// 可选集成检查：使用已安装宿主、临时 DSH_HOME 和内存模型，不连接 QQ 或外部模型。
const runtimePath = process.argv[2] ?? process.env.DSH_RUNTIME_PATH
if (!runtimePath) throw new Error('请传入 @deepseek-ai/dsh 的绝对安装路径，或设置 DSH_RUNTIME_PATH。')
const root = resolve(runtimePath)
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
assert.equal(manifest.name, '@deepseek-ai/dsh')
assert.equal(manifest.version, '0.2.2-rc.5')
const base = join(root, 'node_modules', '@deepseek-ai')
const repo = fileURLToPath(new URL('../', import.meta.url))
const load = path => import(pathToFileURL(path).href)
const dir = mkdtempSync(join(tmpdir(), 'dsh-real-host-'))
process.env.DSH_HOME = join(dir, 'home')
process.env.DSH_TELEMETRY_DISABLED = '1'
process.env.QQ_BOT_APP_ID = ''
process.env.QQ_BOT_APP_SECRET = ''
process.env.CHAT_BOT_COMMANDS = ''

// 不把临时 Web 实例的访问 token 写入检查日志。
const write = process.stdout.write.bind(process.stdout)
process.stdout.write = (chunk, ...args) => write(typeof chunk === 'string'
  ? chunk.replace(/([?&]token=)[^\s]+/g, '$1[redacted]') : chunk, ...args)
const watchdog = setTimeout(() => { console.error('DSH 宿主检查超时。'); process.exit(1) }, 60_000)
const { runProfile } = await load(join(root, 'lib', 'profile-boot.js'))
const { loadLayeredEnv } = await load(join(base, 'dsh-app-boot', 'lib', 'index.js'))
const invocation = join(dir, 'invocation')
mkdirSync(invocation)
writeFileSync(join(invocation, '.env'), readFileSync(join(repo, '.env.example')))
loadLayeredEnv('dsh', invocation)
const { createLaunchEnvironmentSnapshot } = await load(join(base, 'dsh-launch-environment', 'lib', 'index.js'))
const { LlmAdapter } = await load(join(base, 'dsh-llm', 'lib', 'index.js'))
const { DshHostGateway } = await load(join(repo, 'dist', 'host', 'dsh-host-gateway.js'))
const { BotStore } = await load(join(repo, 'dist', 'storage', 'bot-store.js'))
const { SessionRouter, requestIdFor } = await load(join(repo, 'dist', 'core', 'session-router.js'))
const { DshConversation, isControlMessage } = await load(join(repo, 'dist', 'handlers', 'dsh.js'))
const { HostInteractions } = await load(join(repo, 'dist', 'host', 'interactions.js'))
const { runBot } = await load(join(repo, 'dist', 'core', 'bot.js'))
const { startDshBot } = await load(join(repo, 'dist', 'runtime', 'create-bot.js'))
const patch = join(dir, 'smoke.patch.yml')
writeFileSync(patch, '- id: session-telemetry-otel\n  disabled: true\n')
const requests = []
const contains = (request, text) => request.messages.some(message =>
  message.content?.some(part => part.type === 'text' && part.text.includes(text)))
const inputOf = request => {
  const users = request.messages.filter(value => value.role === 'user')
  const message = users.filter(value => typeof value.source?.rpcId === 'string').at(-1) ?? users.at(-1)
  // 文件与记忆参考块位于前面，最后一个文本块才是本轮用户正文。
  return message?.content.filter(part => part.type === 'text').at(-1)?.text
}
let cancelStarted
let operationCalls = 0
let nativeReadFileId
const nativeReadMarker = 'native-reader-content-only-in-stored-file'
const roleChecks = []
const cancellation = new Promise(resolve => { cancelStarted = resolve })

class Adapter extends LlmAdapter {
  async listModels(provider) { return [{ provider, id: 'local', name: 'Local smoke model' }] }
  async resolveModel(provider, model) {
    return { provider, id: model, name: 'Local smoke model', inputModalities: ['text', 'image'], context: { contextWindow: 100_000 }, defaultMaxTokens: 4096 }
  }
  async *stream(options) {
    requests.push(options)
    // 标题等辅助请求也可能调用模型，答案按输入区分，不依赖总调用次数。
    let text = contains(options, 'second-smoke-input') ? 'real-host-answer-2' : 'real-host-answer-1'
    const input = inputOf(options)
    if (input === 'native-read-image') {
      const picture = options.messages.findLast(message => message.role === 'user').content.find(part => part.type === 'image')
      assert.ok(picture, '图片必须到达模型请求')
      const stored = await ctx.attachments.readImage(picture.attachment)
      assert.ok(stored.data.length > 0)
      text = `已读取图片 ${picture.attachment.width} × ${picture.attachment.height}`
    }
    if (input === 'role-tool-smoke') {
      const agent = ctx.agents.requireInitiator()
      const tools = agent.ctx.get('tools')
      const result = await tools.execute({ agent, signal: options.signal,
        calls: [{ type: 'tool-call', id: 'role-call-' + requests.length, name: 'bot_smoke_operation', arguments: '{}' }] })
      roleChecks.push({ sessionId: agent.id, result: result.results[0].result,
        visible: ctx.tools.get('bot_smoke_operation', agent) !== undefined })
      text = result.results[0].result.isError ? 'operation-denied' : 'operation-allowed'
    }
    if (input === 'native-search-project') {
      const agent = ctx.agents.requireInitiator()
      const tools = agent.ctx.get('tools')
      const toolSet = await tools.resolve({ agent, modelSelection: { provider: 'local-smoke', model: 'local' }, signal: options.signal })
      try {
        const result = await tools.execute({ agent, signal: options.signal, toolSet, calls: [
          { type: 'tool-call', id: 'native-list', name: 'list_workspace_files', arguments: '{}' },
          { type: 'tool-call', id: 'native-search', name: 'search_workspace_files', arguments: JSON.stringify({ query: '中文搜索标记' }) },
          { type: 'tool-call', id: 'native-search-file', name: 'search_workspace_files', arguments: JSON.stringify({ path: 'src/example.ts', query: '单文件标记' }) },
        ] })
        text = result.results.map(entry => entry.result.content.find(part => part.type === 'text')?.text).join('\n')
      } finally { toolSet.dispose() }
    }
    if (input === 'native-edit-project') {
      const agent = ctx.agents.requireInitiator()
      const tools = agent.ctx.get('tools')
      const toolSet = await tools.resolve({ agent, modelSelection: { provider: 'local-smoke', model: 'local' }, signal: options.signal })
      try {
        const result = await tools.execute({ agent, signal: options.signal, toolSet, calls: [
          { type: 'tool-call', id: 'edit-' + requests.length, name: 'edit_workspace_file',
            arguments: JSON.stringify({ path: 'notes.txt', oldText: '旧说明', newText: '新说明' }) },
        ] })
        text = result.results[0].result.content.find(part => part.type === 'text')?.text ?? ''
      } finally { toolSet.dispose() }
    }
    if (input === 'native-read-attachment' || input === 'native-read-word' || input === 'native-read-project') {
      const agent = ctx.agents.requireInitiator()
      const tools = agent.ctx.get('tools')
      const attachment = input !== 'native-read-project'
      const tool = attachment ? 'read_attachment' : 'read_workspace_file'
      const manifest = options.messages.filter(message => message.role === 'user').flatMap(message => message.content ?? [])
        .findLast(part => part.type === 'text' && part.text.includes('本轮附件清单'))
      const args = attachment ? { fileId: manifest?.text.match(/file-[a-f0-9]{64}-[\w-]{36}/u)?.[0] } : { path: 'README.md' }
      if (attachment) {
        assert.ok(args.fileId, '模型输入须包含托管附件 ID')
        if (input === 'native-read-attachment') assert.equal(args.fileId, nativeReadFileId)
        assert.ok(!contains(options, input === 'native-read-word' ? '青竹四七' : nativeReadMarker))
      }
      const toolSet = await tools.resolve({ agent, modelSelection: { provider: 'local-smoke', model: 'local' }, signal: options.signal })
      try {
        const withProject = input === 'native-read-word'
        const expected = attachment && !withProject ? ['read_attachment'] : [
          ...(attachment ? [] : ['edit_workspace_file']), 'list_workspace_files', ...(withProject ? ['read_attachment'] : []), 'read_workspace_file', 'search_workspace_files',
        ]
        assert.deepEqual(tools.schemas(agent, toolSet).map(schema => schema.name).sort(), expected)
        const result = await tools.execute({ agent, signal: options.signal, toolSet, calls: [
          { type: 'tool-call', id: 'native-read', name: tool, arguments: JSON.stringify(args) },
          { type: 'tool-call', id: 'native-denied', name: 'bot_smoke_operation', arguments: '{}' },
        ] })
        const [read, denied] = result.results
        assert.equal(read.result.isError, false, JSON.stringify(read.result.content))
        assert.equal(denied.result.isError, true)
        text = read.result.content.find(block => block.type === 'text').text
        if (withProject) {
          const project = await tools.execute({ agent, signal: options.signal, toolSet, calls: [
            { type: 'tool-call', id: 'native-project-read', name: 'read_workspace_file', arguments: JSON.stringify({ path: 'README.md' }) },
          ] })
          assert.equal(project.results[0].result.isError, false)
          text += '\n' + project.results[0].result.content.find(block => block.type === 'text').text
        }
      } finally { toolSet.dispose() }
    }
    if (input === 'approval-smoke-input') {
      const agent = ctx.agents.requireInitiator()
      const decision = await agent.ctx.get('approval').request({ agent, toolName: 'smoke-tool', reason: '确认内存中的测试操作', signal: options.signal })
      text = 'real-host-approval-' + decision
    } else if (input === 'question-smoke-input') {
      const agent = ctx.agents.requireInitiator()
      const answer = await agent.ctx.get('userQuestions').ask({ agent, signal: options.signal,
        questions: [{ id: 'name', question: '测试名称？' }] })
      text = 'real-host-input-' + answer.answers[0].custom
    } else if (input === 'timed-question-smoke-input') {
      const agent = ctx.agents.requireInitiator()
      const answer = await agent.ctx.get('userQuestions').askTimed({ agent, signal: options.signal,
        questions: [{ id: 'timed', question: '限时测试回答？' }] }, 'smoke-timed-call', 100)
      text = 'real-host-timed-' + answer.answers[0].custom
    } else if (input === 'cancel-smoke-input') {
      cancelStarted()
      await delay(60_000, undefined, { signal: options.signal })
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

let ctx, store, interactions, lifetime, bot
const canInteract = task => Boolean(bot?.options.auth.allowed(task.message, ['chat.submit']) && bot.options.auth.isAdministrator(task.message))
const canAnswer = task => bot?.commandAllowed(task.message, 'interaction.input') === true
try {
  const runtime = await runProfile({
    environment: createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }]),
    profile: 'web', patchFiles: [patch], args: ['--no-open', '--port', '0'],
  })
  ctx = runtime.ctx
  assert.equal(typeof ctx.effect, 'function')
  const plugin = await load(join(repo, 'dist', 'index.js'))
  const mounted = ctx.plugin(plugin)
  await mounted.inertia
  assert.equal(mounted.state, 2, '插件应在宿主服务就绪后进入 ACTIVE 状态')
  await mounted.dispose()
  ctx.llm.registerAdapter(['local-smoke'], new Adapter())
  mkdirSync(join(dir, 'workspace'))
  const workspace = await ctx.workspaceRegistry.create(join(dir, 'workspace'))
  const settings = {
    workspaceId: workspace.id, presetId: 'minimal', groupSessionMode: 'shared', ownerUserId: 'alice',
    allowedUserIds: ['alice'], allowedGroupIds: [], dataDir: join(dir, 'bot'), timeoutMs: 10_000,
  }
  store = new BotStore(join(dir, 'bot', 'state.sqlite'))
  lifetime = new AbortController()
  interactions = new HostInteractions(ctx, store, lifetime.signal, 10_000, canInteract, canAnswer)
  let gateway = new DshHostGateway(ctx.sessionController, ctx.workspaceRegistry, store, { host: ctx, interactions })
  let router = new SessionRouter(settings, store, gateway)
  const message = {
    platform: 'qq', botId: 'app', chatType: 'direct', chatId: 'alice', senderId: 'alice',
    messageId: 'm1', text: 'first-smoke-input',
  }
  const session = await router.getOrCreate(message, AbortSignal.timeout(10_000))
  await ctx.sessionController.selectModel({ sessionId: session.sessionId, provider: 'local-smoke', model: 'local' })
  bot = new DshConversation({ botId: 'app', config: settings, router, gateway, store, log: console })
  const replies = []
  const channel = { async listen(receive) {
    await receive({ message, reply: async text => replies.push(text) })
    await receive({ message: { ...message, messageId: 'm2', text: 'second-smoke-input' }, reply: async text => replies.push(text) })
  } }
  await runBot(channel, bot.handler, AbortSignal.timeout(15_000), { queueKey: value => router.keyFor(value), bypassQueue: isControlMessage })
  assert.deepEqual(replies, ['real-host-answer-1', 'real-host-answer-2'])
  const second = requests.find(request => contains(request, 'second-smoke-input'))
  assert.ok(second && contains(second, 'first-smoke-input'), '第二轮应包含第一轮输入')
  assert.ok(contains(second, 'real-host-answer-1'), '第二轮应包含第一轮回答')
  const send = async (text, id) => {
    const output = []
    await runBot({ async listen(receive) {
      await receive({ message: { ...message, text, messageId: id }, reply: async value => output.push(value) })
    } }, bot.handler, AbortSignal.timeout(15_000), { queueKey: value => router.keyFor(value), bypassQueue: isControlMessage })
    return output
  }
  const approvalMessage = { ...message, text: 'approval-smoke-input', messageId: 'approval' }
  const approvalReply = await send(approvalMessage.text, approvalMessage.messageId)
  assert.equal(approvalReply[0], 'real-host-approval-allowed-once')
  assert.equal(interactions.pendingFor(requestIdFor(approvalMessage)).length, 0)
  assert.equal(store.interactionsForTask(requestIdFor(approvalMessage)).length, 0)
  assert.match((await send('\\approve old-id', 'removed-approve'))[0], /未注册或已停用/)
  assert.match((await send('/deny old-id', 'removed-deny'))[0], /未注册或已停用/)
  ctx.agents.get(session.sessionId).ctx.get('approval').setPolicy(ctx.agents.get(session.sessionId), 'never')
  assert.equal((await send('approval-smoke-input', 'never-approval'))[0], 'real-host-approval-rejected')
  assert.equal(interactions.pendingFor(requestIdFor({ ...message, messageId: 'never-approval' })).length, 0)
  ctx.agents.get(session.sessionId).ctx.get('approval').setPolicy(ctx.agents.get(session.sessionId), 'ask')
  const questionMessage = { ...message, text: 'question-smoke-input', messageId: 'question' }
  assert.match((await send(questionMessage.text, questionMessage.messageId))[0], /\/input/)
  const question = interactions.pendingFor(requestIdFor(questionMessage))[0]
  assert.match((await send('/input ' + question.id + ' Alice', 'input-command'))[0], /已提交/)
  await ctx.agents.get(session.sessionId).whenIdle()
  assert.equal((await gateway.getTask({ workspaceId: workspace.id, sessionId: session.sessionId, runId: requestIdFor(questionMessage) }, AbortSignal.timeout(5000))).text,
    'real-host-input-Alice')
  const timedMessage = { ...message, text: 'timed-question-smoke-input', messageId: 'timed-question' }
  assert.match((await send(timedMessage.text, timedMessage.messageId))[0], /\/input/)
  const timed = interactions.pendingFor(requestIdFor(timedMessage))[0]
  await delay(150)
  assert.ok(interactions.pendingFor(requestIdFor(timedMessage)).some(value => value.id === timed.id), 'QQ 应持有原本只有 100ms 的宿主等待声明')
  assert.match((await send('/input ' + timed.id + ' held', 'timed-input-command'))[0], /已提交/)
  await ctx.agents.get(session.sessionId).whenIdle()
  assert.equal((await gateway.getTask({ workspaceId: workspace.id, sessionId: session.sessionId, runId: requestIdFor(timedMessage) }, AbortSignal.timeout(5000))).text,
    'real-host-timed-held')
  const running = send('cancel-smoke-input', 'cancel')
  await cancellation
  assert.match((await send('/status', 'status-command'))[0], /运行中/)
  assert.match((await send('/stop', 'stop-command'))[0], /已请求停止/)
  assert.match((await running)[0], /已停止/)
  await ctx.agents.get(session.sessionId).whenIdle()
  assert.match((await send('/new', 'new-command'))[0], /已切换/)
  const recoveredMessage = { ...message, text: 'background-smoke-input', messageId: 'background' }
  const nextSession = await router.getOrCreate(recoveredMessage, AbortSignal.timeout(5000))
  assert.notEqual(nextSession.sessionId, session.sessionId)
  await ctx.sessionController.selectModel({ sessionId: nextSession.sessionId, provider: 'local-smoke', model: 'local' })
  const task = await gateway.submitTask({ session: nextSession, message: recoveredMessage, requestId: requestIdFor(recoveredMessage),
    replyAddress: { platform: 'qq', botId: 'app', chatType: 'direct', chatId: 'alice', messageId: 'background', receivedAt: Date.now() } }, AbortSignal.timeout(5000))
  await gateway.waitForTask(task, AbortSignal.timeout(10_000))
  lifetime.abort(); interactions.close(); store.close()
  store = new BotStore(join(dir, 'bot', 'state.sqlite'))
  lifetime = new AbortController()
  interactions = new HostInteractions(ctx, store, lifetime.signal, 10_000, canInteract, canAnswer)
  gateway = new DshHostGateway(ctx.sessionController, ctx.workspaceRegistry, store, { host: ctx, interactions })
  router = new SessionRouter(settings, store, gateway)
  bot = new DshConversation({ botId: 'app', config: settings, router, gateway, store, log: console })
  const restored = []
  const recoveryChannel = { async listen() {}, restore: target => async text => restored.push({ target, text }) }
  await bot.recoverOnce(recoveryChannel, AbortSignal.timeout(5000))
  await bot.recoverOnce(recoveryChannel, AbortSignal.timeout(5000))
  assert.equal(restored.length, 1)
  assert.equal(restored[0].target.messageId, 'background')
  // 通过真正的插件入口装配仅微信核心，客户端与模型仍使用内存替身。
  const wxSent = []
  let wxReceive, wxListening = false
  const waitFor = async predicate => {
    const deadline = Date.now() + 10_000
    while (!await predicate()) {
      if (Date.now() > deadline) throw new Error('微信插件装配等待超时')
      await delay(5)
    }
  }
  ctx.provide('weixinClientFactory', () => ({
    async listen(receive, signal, ready) {
      wxReceive = receive; wxListening = true
      ready?.(); ready?.()
      try { if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })) }
      finally { wxListening = false }
    },
    async sendText(target, text) {
      assert.ok(['alice', 'bob'].includes(target.userId))
      assert.equal(target.contextToken, 'private-smoke-context')
      wxSent.push(text)
    },
  }))
  ctx.provide('botCommands', [{ id: 'smoke.ping', name: 'ping', description: '宿主扩展命令',
    permissions: ['help.read'], execution: 'control', execute: () => 'native-extension-ok' }])
  ctx.tools.register({ name: 'bot_smoke_operation', description: '测试执行权限的无副作用工具',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
      render: () => [{ type: 'text', text: 'operation-ok' }] },
    async execute() { operationCalls++; return { ok: true } },
  })
  const nativeFileBody = Buffer.from('%PDF private native fixture')
  const nativeFiles = new Map([['native-input-pdf', { id: 'native-input-pdf', name: 'source.pdf', mediaType: 'application/pdf',
    sizeBytes: nativeFileBody.byteLength, createdAt: Date.now(),
    scope: { botId: 'native-weixin-smoke', workspaceId: workspace.id, platform: 'weixin', accountId: 'wx-smoke',
      chatType: 'direct', chatId: 'alice', threadId: '', ownerId: 'alice' }, origin: { kind: 'incoming', messageId: 'file' } }]])
  const fileRequests = new Set()
  ctx.provide('botFileStore', {
    async get(id) { return nativeFiles.get(id) },
    async put() { throw new Error('本测试通过托管引用注入输入文件') },
    async open(id) { assert.equal(id, 'native-input-pdf'); return (async function* () { yield nativeFileBody })() },
    async delete(id) { nativeFiles.delete(id) },
  })
  ctx.provide('dshFileBridge', {
    acceptedMediaTypes: ['application/pdf'],
    async prepareInputs({ requestId, files }) {
      assert.equal(files[0].id, 'native-input-pdf')
      fileRequests.add(requestId)
      return [{ type: 'text', text: 'native-file-extraction-marker' }]
    },
    async collectOutputs({ task, scope }) {
      if (!fileRequests.has(task.runId)) return []
      nativeFiles.set('native-output-pdf', { id: 'native-output-pdf', name: 'translated.pdf', mediaType: 'application/pdf',
        sizeBytes: 10, createdAt: Date.now(), scope, origin: { kind: 'generated', requestId: task.runId } })
      return [{ id: 'native-output-pdf' }]
    },
  })
  process.env.CHAT_BOT_ID = 'native-weixin-smoke'
  process.env.CHAT_BOT_WORKSPACE_ID = workspace.id
  process.env.CHAT_BOT_DATA_DIR = join(dir, 'weixin-plugin')
  const wxDeployment = [{ platform: 'weixin', accountId: 'wx-smoke', ownerUserId: 'alice', adminUserIds: [], allowedUserIds: ['alice'],
    permissions: ['help.read', 'chat.submit', 'session.reset', 'task.read', 'memory.read', 'memory.write', 'file.read', 'file.send'],
    allowedGroupIds: [], baseURL: 'https://example.invalid', tokenRef: 'SMOKE_WX_TOKEN' }]
  process.env.CHAT_BOT_CHANNELS = JSON.stringify(wxDeployment)
  let wxPlugin = ctx.plugin(plugin)
  await wxPlugin.inertia
  await waitFor(() => wxReceive)
  const wxSend = async (text, messageId, attachments, senderId = 'alice') => {
    const before = wxSent.length
    await wxReceive({ senderId, messageId, text, attachments, replyTarget: { userId: senderId, contextToken: 'private-smoke-context' } })
    await waitFor(() => wxSent.length > before)
    await delay(5)
    return wxSent.at(-1)
  }
  assert.equal(await wxSend('/ping', 'ping'), 'native-extension-ok')
  assert.match(await wxSend('/remember native-memory-reference-marker', 'remember'), /已保存/)
  assert.match(await wxSend('/new', 'new'), /已切换/)
  assert.equal(await wxSend('weixin-native-model-input', 'text'), 'real-host-answer-1')
  const unavailable = await wxSend('timed-question-smoke-input', 'weixin-input-unavailable')
  assert.match(unavailable, /当前聊天无法提交补充回答/)
  assert.doesNotMatch(unavailable, /\/input|等待回答/)
  assert.ok(requests.some(request => contains(request, 'weixin-native-model-input') && contains(request, 'native-memory-reference-marker')),
    '记忆资料必须真正进入 DSH 模型请求')
  assert.ok(!requests.some(request => contains(request, 'private-smoke-context')), '回复令牌不应进入模型')
  assert.match(await wxSend('translate-native-file', 'file', [{ id: 'native-input-pdf' }]), /尚未接入文件发送/)
  assert.ok(requests.some(request => contains(request, 'translate-native-file') && contains(request, 'native-file-extraction-marker')),
    '文件桥内容必须进入真实 DSH 回合')
  assert.ok(nativeFiles.has('native-output-pdf'), '输出须通过宿主文件桥登记')
  assert.ok(!requests.some(request => contains(request, '%PDF private native fixture')), '附件二进制不直接进入模型消息')
  assert.equal(await wxSend('role-tool-smoke', 'ordinary-tool', undefined, 'bob'), 'operation-denied')
  assert.equal(operationCalls, 0)
  assert.equal(roleChecks.at(-1).visible, false, '普通会话不应显示操作工具')
  assert.match(await wxSend('/help', 'ordinary-command', undefined, 'bob'), /管理员/)
  assert.equal(await wxSend('approval-smoke-input', 'ordinary-approval', undefined, 'bob'), 'real-host-approval-rejected')
  assert.match(await wxSend('\\new', 'ordinary-new', undefined, 'bob'), /已切换/)
  assert.match(await wxSend('\\admin add bob', 'unregistered-admin'), /未注册或已停用/)
  await wxPlugin.dispose()
  assert.equal(wxListening, false)
  wxReceive = undefined
  process.env.CHAT_BOT_COMMANDS = JSON.stringify({ access: { help: 'user', 'task.status': 'user', 'smoke.ping': 'user', 'memory.remember': 'user' },
    names: { help: 'usage' }, aliases: { help: ['h'] } })
  wxPlugin = ctx.plugin(plugin)
  await wxPlugin.inertia
  await waitFor(() => wxReceive)
  const publicHelp = await wxSend('\\h', 'public-help', undefined, 'bob')
  assert.match(publicHelp, /\/ping/)
  assert.doesNotMatch(publicHelp, /\/(stop|result|input)\b/)
  assert.equal(await wxSend('/ping', 'public-ping', undefined, 'bob'), 'native-extension-ok')
  assert.match(await wxSend('/remember native-bob-reference', 'public-remember', undefined, 'bob'), /已保存/)
  assert.equal(await wxSend('role-tool-smoke', 'public-command-still-restricted', undefined, 'bob'), 'operation-denied')
  const restrictedSession = roleChecks.at(-1).sessionId
  assert.equal(roleChecks.at(-1).visible, false)
  assert.equal(operationCalls, 0)
  const publicStatus = await wxSend('/status', 'public-status', undefined, 'bob')
  assert.match(publicStatus, /已完成/)
  assert.doesNotMatch(publicStatus, /\/result/)
  assert.match(await wxSend('/stop', 'still-private-stop', undefined, 'bob'), /管理员/)
  assert.equal(await wxSend('approval-smoke-input', 'public-command-still-no-approval', undefined, 'bob'), 'real-host-approval-rejected')
  await wxPlugin.dispose()
  assert.equal(wxListening, false)
  wxReceive = undefined
  wxDeployment[0].adminUserIds = ['bob']
  process.env.CHAT_BOT_CHANNELS = JSON.stringify(wxDeployment)
  wxPlugin = ctx.plugin(plugin)
  await wxPlugin.inertia
  await waitFor(() => wxReceive)
  assert.equal(await wxSend('role-tool-smoke', 'operator-tool', undefined, 'bob'), 'operation-allowed')
  assert.equal(operationCalls, 1)
  assert.equal(roleChecks.at(-1).visible, true)
  assert.notEqual(restrictedSession, roleChecks.at(-1).sessionId)
  assert.equal(await wxSend('approval-smoke-input', 'admin-approval', undefined, 'bob'), 'real-host-approval-allowed-once')
  await wxPlugin.dispose()
  assert.equal(wxListening, false)

  const attachmentLifetime = new AbortController()
  let receiveAttachmentMessage, receiveProjectMessage, fileIngress
  const attachmentReplies = []
  const projectDir = join(dir, 'course-project')
  mkdirSync(projectDir)
  writeFileSync(join(projectDir, 'README.md'), 'project-file-only-marker')
  mkdirSync(join(projectDir, 'src'))
  writeFileSync(join(projectDir, 'src', 'example.ts'), '// module\n// 中文搜索标记\n// 单文件标记')
  const project = await ctx.workspaceRegistry.create(projectDir)
  function nativeChannel(connect) {
    return { async listen(receive, signal, ready) {
      connect(receive)
      ready?.()
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    } }
  }
  const reading = startDshBot({ ...settings, id: 'native-read-attachment', workspaceIds: [project.id], dataDir: join(dir, 'attachment-bot') },
    ['weixin', 'qq'].map(platform => ({ platform, accountId: 'native-reader', ownerUserId: 'alice', allowedUserIds: [], allowedGroupIds: [] })),
    ctx, attachmentLifetime.signal, console, { factories: {
      weixin(_deployment, { files }) { fileIngress = files; return nativeChannel(receive => { receiveAttachmentMessage = receive }) },
      qq() { return nativeChannel(receive => { receiveProjectMessage = receive }) },
    } })
  try {
    await waitFor(() => receiveAttachmentMessage && receiveProjectMessage)
    const message = { platform: 'weixin', botId: 'native-reader', chatType: 'direct', chatId: 'alice', senderId: 'alice',
      messageId: 'read-text', text: 'native-read-attachment' }
    const file = await fileIngress.receive(message, { name: 'memo.txt', mediaType: 'application/octet-stream', sourceId: 'memo' },
      (async function* () { yield Buffer.from(nativeReadMarker) })(), attachmentLifetime.signal)
    nativeReadFileId = file.id
    const qqSend = async (messageId, text, incomingFiles) => {
      let reply
      await receiveProjectMessage({ message: { ...message, platform: 'qq', messageId, text }, incomingFiles, reply: async value => { reply = value } })
      return reply
    }
    assert.match(await qqSend('list-projects', '/ws list'), /course-project/)
    assert.match(await qqSend('select-project', '/ws use course-project'), /已切换.*course-project/)
    const searchReply = await qqSend('search-project', 'native-search-project')
    assert.match(searchReply, /^src\/$/m)
    assert.match(searchReply, /src\/example\.ts:2:.*中文搜索标记/)
    assert.match(searchReply, /src\/example\.ts:3:.*单文件标记/)
    assert.match(await qqSend('read-project', 'native-read-project'), /project-file-only-marker/)
    assert.match(await qqSend('conflict-project', '/ws rename ' + workspace.title), /已被使用/)
    assert.match(await qqSend('rename-project', '/ws rename QQ 联调项目'), /QQ 联调项目/)
    const renamed = ctx.workspaceRegistry.get(project.id)
    assert.equal(renamed.title, 'QQ 联调项目')
    assert.equal(renamed.path, realpathSync(projectDir))
    const native = await ctx.sessionController.create({ workspaceId: project.id, agentPreset: 'minimal' })
    const { sessionId } = native
    const signal = AbortSignal.timeout(10_000)
    await ctx.sessionController.selectModel({ sessionId, provider: 'local-smoke', model: 'local' })
    await ctx.sessionController.prompt({ sessionId, requestId: 'desktop-question', mode: 'queue',
      content: [{ type: 'text', text: 'desktop-question' }] }, signal)
    assert.equal((await ctx.sessionController.wait({ sessionId, timeoutMs: 9_000 }, signal)).reason, 'idle')
    await ctx.sessionController.rename({ sessionId, title: '桌面原生会话' })
    const summary = await qqSend('project-summary', '/ws summary')
    assert.match(summary, /QQ 联调项目/)
    assert.match(summary, /project-file-only-marker/)
    assert.match(summary, /桌面原生会话/)
    assert.equal(await qqSend('history-alias', '/ws history'), summary)
    await qqSend('go-default', '/ws use ' + workspace.id)
    assert.match(await qqSend('use-new-name', '/ws use QQ 联调项目'), /已切换/)
    const notes = join(projectDir, 'notes.txt')
    writeFileSync(notes, '第一行\r\n旧说明\r\n')
    async function preview(id) {
      const reply = await qqSend(id, 'native-edit-project')
      assert.match(reply, /notes\.txt/)
      assert.match(reply, /- 旧说明/)
      assert.match(reply, /\+ 新说明/)
      assert.match(reply, /确认.*取消/s)
      assert.equal(readFileSync(notes, 'utf8'), '第一行\r\n旧说明\r\n')
    }
    await preview('edit-cancel')
    assert.match(await qqSend('cancel-edit', '取消'), /取消|回答已提交/)
    await waitFor(async () => /已完成/.test(await qqSend('status-cancel-' + Date.now(), '/status')))
    assert.match(await qqSend('result-edit-cancel', '/result'), /已取消修改 notes\.txt/)
    assert.equal(readFileSync(notes, 'utf8'), '第一行\r\n旧说明\r\n')
    await preview('edit-stale')
    writeFileSync(notes, '由桌面编辑\r\n旧说明\r\n')
    assert.match(await qqSend('confirm-stale', '确认'), /确认|回答已提交/)
    await waitFor(async () => /已完成/.test(await qqSend('status-stale-' + Date.now(), '/status')))
    assert.match(await qqSend('result-edit-stale', '/result'), /文件在预览后发生变化/)
    assert.equal(readFileSync(notes, 'utf8'), '由桌面编辑\r\n旧说明\r\n')
    writeFileSync(notes, '第一行\r\n旧说明\r\n')
    await preview('edit-apply')
    assert.match(await qqSend('confirm-edit', '确认'), /确认|回答已提交/)
    await waitFor(() => readFileSync(notes, 'utf8') === '第一行\r\n新说明\r\n')
    const wordReply = await qqSend('read-qq-word', 'native-read-word', [{
      sourceId: 'part-1', name: '会议纪要.docx', mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      async *open() { yield readFileSync(join(repo, 'tests/fixtures/qq-document.docx')) },
    }])
    assert.match(wordReply, /课程验收代号是青竹四七/)
    assert.match(wordReply, /project-file-only-marker/)
    const picture = readFileSync(join(repo, 'tests/fixtures/qq-vision.png'))
    const imageReply = await qqSend('read-qq-image', 'native-read-image', [{
      sourceId: 'part-1', name: 'sample.png', mediaType: 'image/png', async *open() { yield picture },
    }])
    assert.match(imageReply, /已读取图片 560 × 300/)
    const badImage = await qqSend('invalid-qq-image', 'read damaged image', [{
      sourceId: 'part-1', name: 'damaged.png', mediaType: 'image/png', async *open() { yield Buffer.from('broken') },
    }])
    assert.match(badImage, /图片.*损坏|图片.*格式/)
    const previousCalls = operationCalls
    await receiveAttachmentMessage({ message: { ...message, attachments: [file] }, reply: async text => attachmentReplies.push(text) })
    assert.match(attachmentReplies[0], new RegExp(nativeReadMarker))
    assert.equal(operationCalls, previousCalls)
  } finally { attachmentLifetime.abort(); await reading }

  console.log('DSH 0.2.2-rc.5 宿主检查通过，已验证 QQ 私聊编辑预览、确认写入、取消与过期版本保护，以及工作区查询、图片、文档、任务和权限。')
} catch (error) {
  console.error('DSH 宿主检查失败：', error)
  process.exitCode = 1
} finally {
  lifetime?.abort()
  interactions?.close()
  store?.close()
  if (ctx) await ctx.fiber.dispose()
  clearTimeout(watchdog)
  rmSync(dir, { recursive: true, force: true })
}
