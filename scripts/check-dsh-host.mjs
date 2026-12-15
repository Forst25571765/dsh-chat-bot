import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
process.env.CHAT_BOT_HISTORY = ''

// 不把临时 Web 实例的访问 token 写入检查日志。
const write = process.stdout.write.bind(process.stdout)
process.stdout.write = (chunk, ...args) => write(typeof chunk === 'string'
  ? chunk.replace(/([?&]token=)[^\s]+/g, '$1[redacted]') : chunk, ...args)
let stage = '启动 Web 宿主'
const watchdog = setTimeout(() => { console.error('DSH 宿主检查超时：' + stage); process.exit(1) }, 60_000)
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
const { LocalFileStore } = await load(join(repo, 'dist', 'storage', 'file-store.js'))
const { resolveBotStorePath } = await load(join(repo, 'dist', 'storage', 'location.js'))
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
const cppBody = Buffer.from('int attachment_budget() { return 800; }\n')
const docBody = readFileSync(join(repo, 'tests', 'fixtures', 'budget.doc'))
const pngBody = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM////ZwAAHu8E/KPItPcAAAAASUVORK5CYII=', 'base64')
const releaseGroupAnswer = Promise.withResolvers()
const attachmentSmoke = { dataDir: join(dir, 'attachment-bot'), groupSession: undefined, groupStarted: false }
const roleChecks = []
const cancellation = new Promise(resolve => { cancelStarted = resolve })
const desktopSessionId = 'desktop-history-smoke'

async function hostUserAttachments(agent, signal) {
  const address = { kind: 'session', sessionId: agent.id }
  const { records } = await ctx.sessionController.events({ address, maxMessages: 100 }, signal)
  return records.findLast(value => value.event.type === 'user/message' && value.event.data.source?.rpcId)
    ?.event.data.content.filter(part => part.type === 'file' || part.type === 'image') ?? []
}

async function readWithHostTools(agent, signal, inputs) {
  const tools = agent.ctx.get('tools')
  const toolSet = await tools.resolve({ agent, modelSelection: { provider: 'local-smoke', model: 'local' }, signal })
  try {
    const { results } = await tools.execute({ agent, signal, toolSet, calls: inputs.map(([id, fileId]) => ({
      type: 'tool-call', id, name: 'read_attachment', arguments: JSON.stringify({ fileId }),
    })) })
    return results.map(value => value.result)
  } finally { toolSet.dispose() }
}

class Adapter extends LlmAdapter {
  async listModels(provider) {
    return ['local', 'text-only'].map(id => ({ provider, id, name: id }))
  }
  async resolveModel(provider, model) {
    return { provider, id: model, name: 'Local smoke model', context: { contextWindow: 100_000 },
      inputModalities: model === 'text-only' ? ['text'] : ['text', 'image'], defaultMaxTokens: 4096 }
  }
  async *stream(options) {
    try { yield* this.runSmokeModel(options) }
    catch (error) {
      if (!options.signal.aborted && error?.code !== 'INTERACTION_INPUT_UNAVAILABLE') console.error('内存模型校验失败：', error)
      throw error
    }
  }
  async *runSmokeModel(options) {
    requests.push(options)
    // 标题等辅助请求也可能调用模型，答案按输入区分，不依赖总调用次数。
    let text = contains(options, 'second-smoke-input') ? 'real-host-answer-2' : 'real-host-answer-1'
    const input = inputOf(options)
    if (input === 'owner-native-export') {
      const agent = ctx.agents.requireInitiator()
      const manifest = options.messages.filter(m => m.role === 'user').flatMap(m => m.content ?? [])
        .findLast(part => part.type === 'text' && part.text.includes('"output":'))
      const { inputs, output } = JSON.parse(manifest.text.split('\n').at(-1))
      assert.equal(readFileSync(inputs[0].path, 'utf8'), 'owner-source')
      const [read] = await readWithHostTools(agent, options.signal, [['owner-read', inputs[0].id]])
      assert.match(read.content[0].text, /owner-source/)
      const path = join(output, 'report.txt')
      writeFileSync(path, 'owner-result')
      const tools = agent.ctx.get('tools')
      const result = await tools.execute({ agent, signal: options.signal, calls: [{
        type: 'tool-call', id: 'deliver-owner', name: 'present', arguments: JSON.stringify({ files: [{ path }] }),
      }] })
      assert.equal(result.results[0].result.isError, false, JSON.stringify(result.results[0].result.content))
      text = 'owner-native-complete'
    }
    if (input === 'history-desktop-start') text = '原生项目的截止时间是周四下午。'
    if (input === 'history-mobile-followup' || input === 'history-desktop-followup') {
      const agent = ctx.agents.requireInitiator()
      assert.equal(agent.id, desktopSessionId)
      assert.ok(contains(options, '原生项目的截止时间是周四下午。'))
      if (input === 'history-desktop-followup') assert.ok(contains(options, '手机接续已完成'))
      const tools = await agent.ctx.get('tools').execute({ agent, signal: options.signal,
        calls: [{ type: 'tool-call', id: input, name: 'bot_smoke_operation', arguments: '{}' }] })
      assert.equal(tools.results[0].result.isError, false)
      const decision = await agent.ctx.get('approval').request({ agent, toolName: 'smoke-tool',
        reason: 'history-round-source', signal: options.signal })
      if (input === 'history-mobile-followup') {
        assert.equal(decision, 'allowed-once')
        text = '手机接续已完成'
      } else {
        assert.equal(decision, 'rejected')
        text = '电脑接续已完成'
      }
    }
    if (input === 'native-read-image') {
      const agent = ctx.agents.requireInitiator()
      const [picture] = await hostUserAttachments(agent, options.signal)
      assert.equal(picture?.type, 'image', '图片必须登记到 DSH 原生会话')
      assert.ok(options.messages.some(message => message.content?.some(part => part.type === 'image'
        && part.attachment.attachmentId === picture.attachment.attachmentId)), '图片必须到达模型请求')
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
        const expected = attachment ? ['read_attachment'] : [
          'edit_workspace_file', 'list_workspace_files', 'read_workspace_file', 'search_workspace_files',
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
        if (input === 'native-read-word') {
          const project = await tools.execute({ agent, signal: options.signal, toolSet, calls: [
            { type: 'tool-call', id: 'native-project-read', name: 'read_workspace_file', arguments: JSON.stringify({ path: 'README.md' }) },
          ] })
          assert.equal(project.results[0].result.isError, true)
        }
      } finally { toolSet.dispose() }
    }
    if (input?.endsWith('\nnative-group-budget')) {
      const agent = ctx.agents.requireInitiator()
      const native = await hostUserAttachments(agent, options.signal)
      assert.deepEqual(native.map(part => [part.type, part.attachment.name]), [['file', 'budget.cpp'], ['file', 'budget.doc']])
      for (const [index, original] of [cppBody, docBody].entries()) {
        const bytes = []
        for await (const chunk of ctx.attachments.readFileStream(native[index].attachment, options.signal)) bytes.push(Buffer.from(chunk))
        assert.deepEqual(Buffer.concat(bytes), original, 'DSH 通用附件必须引用未经改动的原件')
      }
      const [cpp, doc] = await readWithHostTools(agent, options.signal, [
        ['group-cpp', attachmentSmoke.cpp.id], ['group-doc', attachmentSmoke.doc.id],
      ])
      assert.equal(cpp.isError, false, JSON.stringify(cpp.content))
      assert.ok(cpp.content[0].text.includes(cppBody.toString().trim()))
      assert.equal(doc.isError, false, JSON.stringify(doc.content))
      assert.match(doc.content[0].text, /Budget: 800 yuan/)
      attachmentSmoke.groupSession = agent.id
      attachmentSmoke.groupStarted = true
      await releaseGroupAnswer.promise
      text = '程序返回 800。旧版 Word 正文也记录了相同预算。'
    }
    if (input?.endsWith('\nnative-group-followup')) {
      const agent = ctx.agents.requireInitiator()
      assert.equal(agent.id, attachmentSmoke.groupSession)
      assert.ok(contains(options, '程序返回 800'), '追问必须包含上一位群成员的答案')
      assert.deepEqual(await hostUserAttachments(agent, options.signal), [], '追问使用历史中的原生附件引用')
      const [cpp] = await readWithHostTools(agent, options.signal, [['group-cpp-followup', attachmentSmoke.cpp.id]])
      assert.equal(cpp.isError, false, JSON.stringify(cpp.content))
      text = '上一轮的 800 来自 C++ 的 return。'
    }
    if (input === 'native-image-attachment') {
      const agent = ctx.agents.requireInitiator()
      const [image] = await hostUserAttachments(agent, options.signal)
      assert.equal(image?.type, 'image')
      assert.ok(options.messages.some(message => message.content?.some(part => part.type === 'image'
        && part.attachment.attachmentId === image.attachment.attachmentId)))
      const version = await ctx.attachments.readImageRequest(image.attachment, { width: 2, height: 2, maxBytes: 65_536 }, options.signal)
      assert.equal(version.width, 2)
      assert.equal(version.height, 2)
      assert.ok(version.data.length > 0)
      attachmentSmoke.imagePath = ctx.attachments.imageHostPath(image.attachment)
      assert.ok(attachmentSmoke.imagePath?.startsWith(attachmentSmoke.dataDir))
      text = 'DSH 收到有效的 2×2 图片。'
    }
    if (input === 'approval-smoke-input') {
      const agent = ctx.agents.requireInitiator()
      const decision = await agent.ctx.get('approval').request({ agent, toolName: 'smoke-tool', reason: '确认内存中的测试操作', signal: options.signal })
      text = 'real-host-approval-' + decision
    } else if (input === 'weixin-summary-smoke') {
      text = '分析背景。'.repeat(90) + '\n\n结论：配置需要更新。\n\n依据：启动日志有 3 次重试。'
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
  stage = '核心任务与交互'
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
  stage = '真实插件装配与命令授权'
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
    permissions: ['help.read', 'chat.submit', 'session.reset', 'task.read', 'memory.read', 'memory.write', 'file.read', 'file.send',
      'history.read', 'session.resume'],
    allowedGroupIds: [], baseURL: 'https://example.invalid', tokenRef: 'SMOKE_WX_TOKEN' }]
  process.env.CHAT_BOT_CHANNELS = JSON.stringify(wxDeployment)
  let wxPlugin = ctx.plugin(plugin)
  await wxPlugin.inertia
  await waitFor(() => wxReceive)
  const wxSend = async (text, messageId, attachments, senderId = 'alice', quotedText) => {
    const before = wxSent.length
    await wxReceive({ senderId, messageId, text, attachments, quotedText, replyTarget: { userId: senderId, contextToken: 'private-smoke-context' } })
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
  const ordinaryHelp = await wxSend('/help', 'ordinary-command', undefined, 'bob')
  for (const command of ['/help', '/new', '/status', '/result']) assert.ok(ordinaryHelp.includes(command), ordinaryHelp)
  // 该测试渠道显式限制 permissions，未授予 task.stop。
  assert.doesNotMatch(ordinaryHelp, /\/(stop|input|memory|history|ws)\b/)
  assert.match(await wxSend('/stop', 'ordinary-stop-denied', undefined, 'bob'), /没有执行该操作的权限/)
  const summary = await wxSend('weixin-summary-smoke', 'ordinary-summary', undefined, 'bob')
  assert.match(summary, /【摘要 [0-9A-F]{10}】[\s\S]*配置需要更新/)
  const detail = await wxSend('展开', 'ordinary-expand', undefined, 'bob', summary)
  assert.match(detail, /^详细摘要[\s\S]*启动日志有 3 次重试/)
  const repeated = await wxSend('/result', 'ordinary-result', undefined, 'bob')
  const code = /【摘要 ([0-9A-F]{10})】/.exec(repeated)?.[1]
  assert.ok(code, repeated)
  assert.equal(await wxSend('展开 ' + code, 'ordinary-expand-code', undefined, 'bob'), detail)
  assert.equal(await wxSend('approval-smoke-input', 'ordinary-approval', undefined, 'bob'), 'real-host-approval-rejected')
  assert.match(await wxSend('\\new', 'ordinary-new', undefined, 'bob'), /已切换/)
  assert.match(await wxSend('\\admin add bob', 'unregistered-admin'), /未注册或已停用/)
  await wxPlugin.dispose()
  assert.equal(wxListening, false)
  wxReceive = undefined
  process.env.CHAT_BOT_COMMANDS = JSON.stringify({ access: { 'task.stop': 'admin', 'task.result': 'admin', 'smoke.ping': 'user', 'memory.remember': 'user' },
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
  const hostApprovals = ctx.on('approval/request', (request, next) => request.reason === 'history-round-source' ? 'rejected' : next(), { prepend: true })
  wxPlugin = ctx.plugin(plugin)
  await wxPlugin.inertia
  await waitFor(() => wxReceive)
  assert.equal(await wxSend('role-tool-smoke', 'operator-tool', undefined, 'bob'), 'operation-allowed')
  assert.equal(operationCalls, 1)
  assert.equal(roleChecks.at(-1).visible, true)
  assert.notEqual(restrictedSession, roleChecks.at(-1).sessionId)
  assert.equal(await wxSend('approval-smoke-input', 'admin-approval', undefined, 'bob'), 'real-host-approval-allowed-once')
  assert.match(await wxSend('/history', 'admin-without-history-grant', undefined, 'bob'), /相应授权/)

  // 在另一个工作区预先建立并释放 DSH 原生会话，用 Bot 恢复已落盘的同一 ID。
  stage = '创建并保存原生桌面会话'
  const desktopPath = join(dir, 'desktop-workspace')
  mkdirSync(desktopPath)
  const desktopWorkspace = await ctx.workspaceRegistry.create(desktopPath)
  const desktopHandle = await ctx.agents.create({ sessionId: desktopSessionId, meta: { cwd: desktopPath, agentPreset: 'minimal' } })
  await desktopWorkspace.attachSession(desktopSessionId)
  await ctx.sessionController.selectModel({ sessionId: desktopSessionId, provider: 'local-smoke', model: 'local' })
  const desktopPrompt = async input => {
    await ctx.sessionController.prompt({ sessionId: desktopSessionId, requestId: input, mode: 'queue',
      content: [{ type: 'text', text: input }] }, AbortSignal.timeout(5000))
    await ctx.agents.get(desktopSessionId).whenIdle()
  }
  await desktopPrompt('history-desktop-start')
  await ctx.sessionController.rename({ sessionId: desktopSessionId, title: '宿主续聊测试' })
  await desktopHandle.dispose()
  assert.equal(ctx.agents.get(desktopSessionId), undefined)
  stage = '读取已保存的原生会话'
  const history = await wxSend('/history 今天 宿主续聊测试 --extract 截止时间', 'desktop-history')
  assert.match(history, /宿主续聊测试/)
  assert.match(history, /原生项目的截止时间是周四下午/)
  assert.match(history, new RegExp('ID ' + desktopSessionId))
  stage = '从 Bot 恢复已保存的原生会话'
  assert.match(await wxSend('/resume ' + desktopSessionId, 'desktop-resume'), /已切换/)
  assert.equal(await wxSend('history-mobile-followup', 'desktop-from-mobile'), '手机接续已完成')
  stage = '从 DSH 端继续 Bot 已接续的回合'
  try { await desktopPrompt('history-desktop-followup') }
  finally { hostApprovals() }
  const nativeTranscript = await ctx.sessionController.events({ address: { kind: 'session', sessionId: desktopSessionId }, maxMessages: 20 },
    AbortSignal.timeout(5000))
  assert.ok(nativeTranscript.records.some(({ event }) => event.type === 'assistant/message'
    && event.data.message.content.some(part => part.type === 'text' && part.text === '电脑接续已完成')))
  await wxPlugin.dispose()
  assert.equal(wxListening, false)

  stage = '附件上传、群聊和清理'
  const attachmentLifetime = new AbortController()
  let receiveAttachmentMessage, receiveProjectMessage, fileIngress
  const attachmentReplies = new Map()
  const identity = { platform: 'weixin', accountId: 'native-reader' }
  const qqIdentity = { platform: 'qq', accountId: 'native-reader' }
  const attachmentBotId = 'native-read-attachment'
  let attachmentModel = 'local'
  const projectDir = join(dir, 'course-project')
  mkdirSync(projectDir)
  writeFileSync(join(projectDir, 'README.md'), 'project-file-only-marker')
  mkdirSync(join(projectDir, 'src'))
  writeFileSync(join(projectDir, 'src', 'example.ts'), '// module\n// 中文搜索标记\n// 单文件标记')
  const project = await ctx.workspaceRegistry.create(projectDir)
  const attachmentHost = {
    root: ctx.root, get: ctx.get.bind(ctx), on: ctx.on.bind(ctx), agents: ctx.agents, tools: ctx.tools,
    emit: ctx.emit.bind(ctx), waterfall: ctx.waterfall.bind(ctx),
    workspaceRegistry: ctx.workspaceRegistry,
    sessionController: new Proxy(ctx.sessionController, { get(controller, key) {
      if (key === 'create') return async request => {
        const session = await controller.create(request)
        await controller.selectModel({ sessionId: session.sessionId, provider: 'local-smoke', model: attachmentModel })
        return session
      }
      const value = controller[key]
      return typeof value === 'function' ? value.bind(controller) : value
    } }),
  }
  function nativeChannel(connect) {
    return { async listen(receive, signal, ready) {
      connect(receive)
      ready?.()
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    } }
  }
  // 内置 minimal 缺少 present。用 Web 默认 standard 验证实际的 Preset 传递和文件交付。
  const reading = startDshBot({ ...settings, presetId: 'standard', ownerNative: true, id: attachmentBotId,
    workspaceIds: [project.id], dataDir: attachmentSmoke.dataDir,
    commands: { access: { 'task.stop': 'user' } } },
    [identity, qqIdentity].map(channel => ({ ...channel, ownerUserId: 'alice', allowedUserIds: ['bob'], allowedGroupIds: ['budget-group', 'other-group'] })),
    attachmentHost, attachmentLifetime.signal, console, { factories: {
      weixin(_deployment, { files }) { fileIngress = files; return nativeChannel(receive => { receiveAttachmentMessage = receive }) },
      qq() { return nativeChannel(receive => { receiveProjectMessage = receive }) },
    } })
  try {
    await waitFor(() => receiveAttachmentMessage && receiveProjectMessage)
    const message = { platform: 'weixin', botId: 'native-reader', chatType: 'direct', chatId: 'alice', senderId: 'alice',
      messageId: 'read-text', text: 'native-read-attachment' }
    const upload = (owner, name, bytes, mediaType = 'application/octet-stream') => fileIngress.receive(owner,
      { name, mediaType, sourceId: name, sizeBytes: bytes.length },
      (async function* () { yield bytes })(), attachmentLifetime.signal)
    const publish = async incoming => {
      await receiveAttachmentMessage({ message: incoming, reply: async text => attachmentReplies.set(incoming.messageId, text) })
      return attachmentReplies.get(incoming.messageId)
    }
    const file = await upload(message, 'memo.txt', Buffer.from(nativeReadMarker))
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
    assert.match(await qqSend('go-default', '/ws use ' + workspace.id), /已切换/)
    assert.match(await qqSend('find-native-project', '/history 桌面原生会话'), /QQ 联调项目/)
    assert.match(await qqSend('resume-native-project', '/resume ' + sessionId), /已切换会话/)
    assert.match(await qqSend('current-native-project', '/history current'), new RegExp(sessionId))
    assert.match(await qqSend('continue-native-project', 'cross-workspace-followup'), /real-host-answer/)
    const continued = await ctx.sessionController.events({ address: { kind: 'session', sessionId }, maxMessages: 20 }, signal)
    assert.ok(continued.records.some(({ event }) => event.type === 'user/message'
      && event.data.content.some(part => part.type === 'text' && part.text === 'cross-workspace-followup')))
    assert.match(await qqSend('new-after-native-project', '/new'), /原生 DSH 新会话/)
    assert.match(await qqSend('current-after-new', '/ws'), new RegExp('当前工作区：' + workspace.title))
    assert.match(await qqSend('owner-file', 'owner-native-export', [{
      sourceId: 'owner-file', name: 'source.txt', mediaType: 'text/plain', async *open() { yield Buffer.from('owner-source') },
    }]), /本版结果/)
    assert.match(await qqSend('owner-file-list', '/files'), /report\.txt/)
    assert.match(await qqSend('owner-vision', 'native-read-image', [{
      sourceId: 'owner-image', name: 'image.png', mediaType: 'image/png', async *open() { yield pngBody },
    }]), /已读取图片 2 × 2/)
    const previousOperations = operationCalls
    const prompt = await qqSend('owner-guard', 'role-tool-smoke')
    assert.match(prompt, /bot_smoke_operation/)
    assert.equal(operationCalls, previousOperations)
    const confirm = prompt.match(/\/input input-[\w-]+ 确认/u)?.[0]
    assert.ok(confirm)
    assert.match(await qqSend('owner-confirm', confirm), /回答已提交/)
    await waitFor(() => operationCalls === previousOperations + 1)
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
    assert.doesNotMatch(wordReply, /project-file-only-marker/)
    const qqPicture = readFileSync(join(repo, 'tests/fixtures/qq-vision.png'))
    const imageReply = await qqSend('read-qq-image', 'native-read-image', [{
      sourceId: 'part-1', name: 'sample.png', mediaType: 'image/png', async *open() { yield qqPicture },
    }])
    assert.match(imageReply, /已读取图片 560 × 300/)
    const badImage = await qqSend('invalid-qq-image', 'read damaged image', [{
      sourceId: 'part-1', name: 'damaged.png', mediaType: 'image/png', async *open() { yield Buffer.from('broken') },
    }])
    assert.match(badImage, /图片.*损坏|图片.*格式/)
    const previousCalls = operationCalls
    assert.match(await publish({ ...message, attachments: [file] }), new RegExp(nativeReadMarker))
    assert.equal(operationCalls, previousCalls)

    // A 的回复尚未完成时，B 的两个追问排到同一 DSH 会话。B 可独立取消其中一条。
    const original = { ...message, chatType: 'group', chatId: 'budget-group', messageId: 'group-file', text: 'native-group-budget' }
    attachmentSmoke.cpp = await upload(original, 'budget.cpp', cppBody, 'text/x-c++src')
    attachmentSmoke.doc = await upload(original, 'budget.doc', docBody, 'application/msword')
    const first = publish({ ...original, attachments: [attachmentSmoke.cpp, attachmentSmoke.doc] })
    await Promise.race([waitFor(() => attachmentSmoke.groupStarted), first.then(text => {
      if (!attachmentSmoke.groupStarted) throw new Error('附件首轮未读取文件：' + text)
    })])
    const followup = { ...original, messageId: 'group-reply', senderId: 'bob', replyToMessageId: original.messageId, text: 'native-group-followup' }
    const queued = { ...followup, messageId: 'group-cancelled', text: '不得进入模型的已取消任务' }
    const second = publish(followup)
    const cancelled = publish(queued)
    const runId = requestIdFor(queued)
    await waitFor(async () => {
      const state = await ctx.sessionController.state({ sessionId: attachmentSmoke.groupSession }, attachmentLifetime.signal)
      return state.running && state.queue?.some(item => item.rpcId === runId)
    })
    const asBob = { ...followup, replyToMessageId: undefined }
    const firstId = requestIdFor(original)
    assert.match(await publish({ ...asBob, messageId: 'stop-other', text: '/stop ' + firstId.slice(-12) }), /没有找到你/)
    assert.match(await publish({ ...asBob, messageId: 'stop-own', text: '/stop ' + runId.slice(-12) }), /已请求停止任务/)
    releaseGroupAnswer.resolve()
    assert.match(await first, /程序返回 800。旧版 Word 正文/)
    assert.equal(await second, '上一轮的 800 来自 C++ 的 return。')
    assert.match(await cancelled, /已停止/)
    assert.ok(!requests.some(request => contains(request, '不得进入模型的已取消任务')))
    assert.match(await publish({ ...followup, chatId: 'other-group', messageId: 'cross-group' }), /找不到被引用的附件消息/)

    const hostImage = (await ctx.attachments.saveImages([{ data: pngBody, mediaType: 'image/png', name: 'host-image.png' }]))[0]
    const hostImagePath = ctx.attachments.imageHostPath(hostImage)
    const picture = { ...message, messageId: 'native-image', text: 'native-image-attachment' }
    const imageFile = await upload(picture, 'sample.png', pngBody)
    assert.equal(await publish({ ...picture, attachments: [imageFile] }), 'DSH 收到有效的 2×2 图片。')
    assert.notEqual(attachmentSmoke.imagePath, hostImagePath)

    attachmentModel = 'text-only'
    const refused = { ...picture, messageId: 'image-on-text-model' }
    const refusedFile = await upload(refused, 'sample.png', pngBody, 'image/png')
    assert.match(await publish({ ...refused, attachments: [refusedFile] }), /当前 DSH 模型不支持图片输入/)
    attachmentSmoke.hostImagePath = hostImagePath
    attachmentSmoke.imageFile = imageFile
  } finally {
    releaseGroupAnswer.resolve()
    attachmentLifetime.abort()
    await reading
  }
  const attachmentDatabase = resolveBotStorePath(attachmentSmoke.dataDir, attachmentBotId, [identity, qqIdentity])
  const expiredTasks = new BotStore(attachmentDatabase)
  try {
    const directory = attachmentDatabase + '.attachments'
    assert.equal(readdirSync(directory).length, 11, '含主人原件、图片和交付版本，追问不得另存 .cpp 与 .doc 原件')
    const files = new LocalFileStore(directory, expiredTasks, () => Date.now() + 25 * 60 * 60 * 1000)
    assert.equal(existsSync(attachmentSmoke.imagePath), true)
    files.sweep(true)
    assert.equal(existsSync(attachmentSmoke.imagePath), false)
    assert.equal(existsSync(attachmentSmoke.hostImagePath), true, 'Bot 清理不应删除 DSH 自有附件')
    assert.equal(await files.get(attachmentSmoke.imageFile.id, AbortSignal.timeout(1000)), undefined)
    assert.deepEqual(readdirSync(directory), [])
  } finally { expiredTasks.close() }

  console.log('DSH 0.2.2-rc.5 宿主检查通过，已验证命令权限、微信摘要展开、工作区读写、原生会话新建与接续、附件处理、工具确认、present 交付、群内共享及清理。')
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
