import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
const patch = join(dir, 'smoke.patch.yml')
writeFileSync(patch, '- id: session-telemetry-otel\n  disabled: true\n')
const requests = []
const contains = (request, text) => request.messages.some(message =>
  message.content?.some(part => part.type === 'text' && part.text.includes(text)))
const inputOf = request => {
  const users = request.messages.filter(value => value.role === 'user')
  const message = users.filter(value => typeof value.source?.rpcId === 'string').at(-1) ?? users.at(-1)
  return message?.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
}
let cancelStarted
const cancellation = new Promise(resolve => { cancelStarted = resolve })

class Adapter extends LlmAdapter {
  async listModels(provider) { return [{ provider, id: 'local', name: 'Local smoke model' }] }
  async resolveModel(provider, model) {
    return { provider, id: model, name: 'Local smoke model', context: { contextWindow: 100_000 }, defaultMaxTokens: 4096 }
  }
  async *stream(options) {
    requests.push(options)
    // 标题等辅助请求也可能调用模型，答案按输入区分，不依赖总调用次数。
    let text = contains(options, 'second-smoke-input') ? 'real-host-answer-2' : 'real-host-answer-1'
    const input = inputOf(options)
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

let ctx, store, interactions, lifetime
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
    workspaceId: workspace.id, presetId: 'minimal', groupSessionMode: 'shared',
    allowedUserIds: ['alice'], allowedGroupIds: [], dataDir: join(dir, 'bot'), timeoutMs: 10_000,
  }
  store = new BotStore(join(dir, 'bot', 'state.sqlite'))
  lifetime = new AbortController()
  interactions = new HostInteractions(ctx, store, lifetime.signal, 10_000)
  let gateway = new DshHostGateway(ctx.sessionController, ctx.workspaceRegistry, store, { host: ctx, interactions })
  let router = new SessionRouter(settings, store, gateway)
  const message = {
    platform: 'qq', botId: 'app', chatType: 'direct', chatId: 'alice', senderId: 'alice',
    messageId: 'm1', text: 'first-smoke-input',
  }
  const session = await router.getOrCreate(message, AbortSignal.timeout(10_000))
  await ctx.sessionController.selectModel({ sessionId: session.sessionId, provider: 'local-smoke', model: 'local' })
  let bot = new DshConversation({ botId: 'app', config: settings, router, gateway, store, log: console })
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
  if (!approvalReply[0]?.includes('/approve')) {
    const history = await ctx.sessionController.events({ address: { kind: 'session', sessionId: session.sessionId }, maxMessages: 5 }, AbortSignal.timeout(5000))
    console.error('审批检查的宿主结束原因：', history.records.filter(value => value.event.type === 'turn/end').at(-1)?.event.data.reason)
  }
  assert.match(approvalReply[0], /\/approve/)
  const approval = interactions.pendingFor(requestIdFor(approvalMessage))[0]
  assert.ok(approval)
  assert.match((await send('/approve ' + approval.id, 'approve-command'))[0], /已提交/)
  await ctx.agents.get(session.sessionId).whenIdle()
  assert.equal((await gateway.getTask({ workspaceId: workspace.id, sessionId: session.sessionId, runId: requestIdFor(approvalMessage) }, AbortSignal.timeout(5000))).text,
    'real-host-approval-allowed-once')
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
  interactions = new HostInteractions(ctx, store, lifetime.signal, 10_000)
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
    while (!predicate()) {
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
      assert.equal(target.userId, 'alice')
      assert.equal(target.contextToken, 'private-smoke-context')
      wxSent.push(text)
    },
  }))
  ctx.provide('botCommands', [{ id: 'smoke.ping', name: 'ping', description: '宿主扩展命令',
    permissions: ['help.read'], execution: 'control', execute: () => 'native-extension-ok' }])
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
  process.env.CHAT_BOT_CHANNELS = JSON.stringify([{ platform: 'weixin', accountId: 'wx-smoke', allowedUserIds: ['alice'],
    permissions: ['help.read', 'chat.submit', 'session.reset', 'task.read', 'memory.read', 'memory.write', 'file.read', 'file.send'],
    allowedGroupIds: [], baseURL: 'https://example.invalid', tokenRef: 'SMOKE_WX_TOKEN' }])
  const wxPlugin = ctx.plugin(plugin)
  await wxPlugin.inertia
  await waitFor(() => wxReceive)
  const wxSend = async (text, messageId, attachments) => {
    const before = wxSent.length
    await wxReceive({ senderId: 'alice', messageId, text, attachments, replyTarget: { userId: 'alice', contextToken: 'private-smoke-context' } })
    await waitFor(() => wxSent.length > before)
    await delay(5)
    return wxSent.at(-1)
  }
  assert.equal(await wxSend('/ping', 'ping'), 'native-extension-ok')
  assert.match(await wxSend('/remember native-memory-reference-marker', 'remember'), /已保存/)
  assert.match(await wxSend('/new', 'new'), /已切换/)
  assert.equal(await wxSend('weixin-native-model-input', 'text'), 'real-host-answer-1')
  assert.ok(requests.some(request => contains(request, 'weixin-native-model-input') && contains(request, 'native-memory-reference-marker')),
    '记忆资料必须真正进入 DSH 模型请求')
  assert.ok(!requests.some(request => contains(request, 'private-smoke-context')), '回复令牌不应进入模型')
  assert.match(await wxSend('translate-native-file', 'file', [{ id: 'native-input-pdf' }]), /尚未接入文件发送/)
  assert.ok(requests.some(request => contains(request, 'translate-native-file') && contains(request, 'native-file-extraction-marker')),
    '文件桥内容必须进入真实 DSH 回合')
  assert.ok(nativeFiles.has('native-output-pdf'), '输出须通过宿主文件桥登记')
  assert.ok(!requests.some(request => contains(request, '%PDF private native fixture')), '附件二进制不直接进入模型消息')
  await wxPlugin.dispose()
  assert.equal(wxListening, false)
  console.log('DSH 0.2.2-rc.5 宿主检查通过：加载卸载、多轮、切换、状态、停止、审批、补充输入与恢复、无 QQ 的微信插件装配、扩展命令、记忆及文件桥接；never 策略保持拒绝。')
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
