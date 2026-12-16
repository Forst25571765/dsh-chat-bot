import { join } from 'node:path'
import { BotRuntime } from '../core/bot.js'
import { BotApplication } from '../core/application.js'
import { AuthorizationService } from '../core/authorization.js'
import { ChannelRegistry } from '../core/channels.js'
import { SessionRouter } from '../core/session-router.js'
import { BotError } from '../core/errors.js'
import { errorLabel, type Log } from '../core/ports/logging.js'
import type { BotConfig } from '../core/config.js'
import type { ChannelAdapter } from '../core/contracts.js'
import type { ChannelBinding } from '../core/ports/channel.js'
import type { BotRepository, ReplyContextRepository } from '../core/ports/repositories.js'
import type { DshGateway } from '../core/ports/backend.js'
import type { CommandDefinition } from '../core/commands/registry.js'
import type { CommandContext } from '../core/commands/types.js'
import type { FileIngress, FileStore } from '../core/ports/files.js'
import { attachmentReadBridge, type DshFileBridge } from '../host/dsh-files.js'
export type { DshFileBridge } from '../host/dsh-files.js'
import { HostAccess } from '../host/access.js'
import { registerAttachmentReader } from '../host/read-attachment.js'
import { registerWorkspaceTools } from '../host/read-workspace.js'
import { registerWorkspaceEditor, workspaceEditFileSystem } from '../host/workspace-edit.js'
import { createCommandRegistry } from '../commands/index.js'
import { BotStore } from '../storage/bot-store.js'
import { LocalFileStore } from '../storage/file-store.js'
import { ManagedDshFiles } from '../host/native-attachments.js'
import { OwnerDeliveries } from '../host/owner-deliveries.js'
import { resolveBotStorePath } from '../storage/location.js'
import { DshHostGateway, type DshHostIntegration, type HostSessionController, type HostWorkspaceRegistry } from '../host/dsh-host-gateway.js'
import type { TaskRecord } from '../core/ports/repositories.js'
import { HostInteractions, type HostControlContext } from '../host/interactions.js'
import { createQqClient, QqAdapter } from '../channels/qq/index.js'
import { qqReplyPolicy } from '../channels/qq/reply.js'
import { createWeixinAdapter, createClawBotWeixinClient, DEFAULT_ILINK_BASE_URL, WeixinLocalStore,
  type WeixinConfig, type WeixinClient } from '../channels/weixin/index.js'
import type { ChannelDeployment } from './config.js'

export interface CreateBotOptions {
  readonly config: BotConfig
  readonly store: BotRepository
  readonly gateway: DshGateway
  readonly channels: readonly ChannelBinding[]
  readonly log: Log
  readonly commands?: readonly CommandDefinition<CommandContext>[]
  readonly fileStore?: FileStore
}

export function createBot(options: CreateBotOptions) {
  const botId = options.config.id ?? 'default'
  const channels = new ChannelRegistry(options.channels)
  const config = { ...options.config, id: botId, channels: channels.policies() }
  const auth = new AuthorizationService(botId, () => channels.policies(), () => config.history?.grants ?? [])
  const router = new SessionRouter(config, options.store, options.gateway)
  const commands = createCommandRegistry({ ...config.commands, prefixes: config.commandPrefixes, ownerNative: config.ownerNative,
    memory: config.memory?.enabled, commands: options.commands })
  const application = new BotApplication({ ...options, config, auth, router, commands, replies: channels })
  const runtime = new BotRuntime(application.handler, {
    queueKey: (message, incoming) => router.queueKeyFor(commands.parse(message.text).kind === 'command'
      ? { ...message, replyToMessageId: undefined } : message, incoming),
    bypassQueue: (message, incoming) => application.isControlMessage(message, incoming)
      || (message.chatType === 'group' && application.isAttachmentDiscussion(message, incoming)),
  })
  return { application, runtime, channels, auth, router, commands,
    async run(signal: AbortSignal): Promise<void> {
      commands.seal()
      if (signal.aborted) return
      const active = channels.bindings().filter(binding => binding.authorization.enabled !== false)
      if (!active.length) throw new BotError('CHANNEL_CONFIG', '没有启用的渠道。')
      const stop = new AbortController()
      const lifetime = AbortSignal.any([signal, stop.signal])
      let recovery: Promise<void> | undefined
      try {
        await Promise.all(active.map(async binding => {
          try {
            await runtime.listen(binding.adapter, lifetime, binding, () => {
              channels.ready(binding.platform, binding.accountId)
              recovery ??= application.startRecovery(channels, lifetime)
              void recovery.catch(error => { if (!lifetime.aborted) options.log.error('机器人恢复失败：' + errorLabel(error)) })
            })
          } catch (error) { if (!lifetime.aborted) options.log.error('渠道连接停止：' + errorLabel(error)) }
          finally { channels.disconnected(binding.platform, binding.accountId) }
        }))
      } finally {
        stop.abort()
        await recovery?.catch(() => undefined)
      }
      if (!signal.aborted) throw new BotError('CHANNELS_STOPPED', '全部渠道监听已停止。')
    },
  }
}

export type DshBotHost = HostControlContext & { readonly sessionController: HostSessionController; readonly workspaceRegistry: HostWorkspaceRegistry;
  readonly root?: object; get?(name: string): unknown }
export type WeixinClientFactory = (config: WeixinConfig) => WeixinClient | Promise<WeixinClient>
export type ChannelFactory = (config: ChannelDeployment, context: { readonly contexts: ReplyContextRepository; readonly files: FileIngress; readonly log: Log; readonly env: NodeJS.ProcessEnv }) => ChannelAdapter | Promise<ChannelAdapter>

export async function startDshBot(config: BotConfig, deployments: readonly ChannelDeployment[], host: DshBotHost,
  signal: AbortSignal, log: Log, options: { readonly env?: NodeJS.ProcessEnv; readonly weixinClientFactory?: WeixinClientFactory;
    readonly factories?: Readonly<Record<string, ChannelFactory>>; readonly commands?: readonly CommandDefinition<CommandContext>[];
    readonly fileStore?: FileStore; readonly dshFiles?: DshFileBridge } = {}): Promise<void> {
  if (signal.aborted) return
  const env = options.env ?? process.env
  const storePath = resolveBotStorePath(config.dataDir, config.id ?? 'default', deployments)
  const store = new BotStore(storePath)
  const local = new AbortController()
  const lifetime = AbortSignal.any([signal, local.signal])
  let interactions: HostInteractions | undefined
  let access: HostAccess | undefined
  let disposeReader: (() => void) | undefined
  let nativeFiles: ManagedDshFiles | undefined
  let disposeWorkspaceTools: (() => void) | undefined
  let disposeWorkspaceEditor: (() => void) | undefined
  let fileSweep: ReturnType<typeof setInterval> | undefined
  try {
    const toolRegistry = !options.dshFiles && host.tools?.register ? { register: host.tools.register.bind(host.tools) } : undefined
    const localFiles = !options.fileStore && toolRegistry ? new LocalFileStore(`${storePath}.attachments`, store) : undefined
    const fileStore = options.fileStore ?? localFiles
    let bot: ReturnType<typeof createBot> | undefined
    if (localFiles) nativeFiles = ManagedDshFiles.create(host, localFiles, {
      open: (message, file, readSignal) => bot!.application.services.files.open(message, file, readSignal),
    })
    const dshFiles = options.dshFiles ?? nativeFiles ?? (toolRegistry && attachmentReadBridge)
    const work = storePath + '.work'
    const ownerDeliveries = config.ownerNative && fileStore && !options.dshFiles
      ? new OwnerDeliveries(work, fileStore, {
        open: (message, file, signal) => bot!.application.services.files.open(message, file, signal),
      }, config.files, host.get?.('fs') as { processPathFromHostPath(path: string): string | undefined } | undefined, nativeFiles)
      : undefined
    if (localFiles || ownerDeliveries) {
      const sweep = (startup = false) => {
        try { localFiles?.sweep(startup); nativeFiles?.sweep(); OwnerDeliveries.sweep(work, id => store.getTask(id)) }
        catch (error) { log.warn('附件清理失败：' + errorLabel(error)) }
      }
      sweep(true)
      fileSweep = setInterval(sweep, 60_000).unref()
    }
    const contexts: ReplyContextRepository = { getReplyContext: id => store.getReplyContext(id), putReplyContext: value => store.putReplyContext(value) }
    const bindings: ChannelBinding[] = []
    for (const deployment of deployments.filter(channel => channel.enabled !== false)) {
      let adapter: ChannelAdapter
      const factory = options.factories?.[deployment.platform]
      const files: FileIngress = { async receive(message, file, content, receiveSignal) {
        if (message.platform !== deployment.platform || message.botId !== deployment.accountId) throw new BotError('CHANNEL_MISMATCH', '附件来源与注册渠道账号不一致。')
        if (!bot) throw new BotError('FILE_UNAVAILABLE', 'Bot 文件入口尚未就绪。')
        return bot.application.services.files.receive(message, file, content, receiveSignal)
      } }
      if (factory) adapter = await factory(deployment, { contexts, files, log, env })
      else if (deployment.platform === 'qq') {
        const appSecret = env[deployment.secretEnv ?? 'QQ_BOT_APP_SECRET']?.trim()
        if (!appSecret) throw new BotError('CHANNEL_CONFIG', 'QQ 渠道缺少配置的 AppSecret。')
        adapter = new QqAdapter(deployment.accountId, await createQqClient({ appId: deployment.accountId, appSecret }), log, false,
          qqReplyPolicy(deployment.replyTtlMs))
      } else if (deployment.platform === 'weixin') {
        if (options.weixinClientFactory) {
          const weixin = { botId: deployment.accountId, baseURL: deployment.baseURL ?? '', tokenRef: deployment.tokenRef ?? '' }
          adapter = createWeixinAdapter(weixin, await options.weixinClientFactory(weixin), { contexts, recoveryTtlMs: deployment.replyTtlMs, log })
        } else {
          const weixinStore = new WeixinLocalStore(join(config.dataDir, 'weixin'))
          const saved = weixinStore.loadCredentials(deployment.accountId)
          const weixin = {
            botId: deployment.accountId,
            baseURL: deployment.baseURL?.trim() || saved?.baseURL || DEFAULT_ILINK_BASE_URL,
            tokenRef: deployment.tokenRef?.trim() || deployment.accountId,
          }
          const client = createClawBotWeixinClient(weixin, {
            store: weixinStore, env, contextTtlMs: deployment.replyTtlMs,
            debugProtocol: env.WEIXIN_DEBUG_PROTOCOL === '1', log,
          })
          adapter = createWeixinAdapter(weixin, client, { contexts, recoveryTtlMs: deployment.replyTtlMs, log })
        }
      } else throw new BotError('CHANNEL_CONFIG', '启用的渠道尚未提供客户端工厂。')
      bindings.push({ ...deployment, adapter, authorization: { ...deployment, groupSessionMode: deployment.groupSessionMode ?? config.groupSessionMode } })
    }
    const modeForTask = (task: TaskRecord) => bot?.application.services.permissions.modeForTask(task) ?? 'strict'
    interactions = new HostInteractions(host, store, lifetime, config.interactionTimeoutMs,
      task => Boolean(bot?.auth.allowed(task.message, ['chat.submit']) && bot.auth.isAdministrator(task.message)
        && bot.auth.canContinue(task.message, task.session)),
      task => bot?.application.commandAllowed(task.message, 'interaction.input') === true,
      modeForTask)
    const integration: DshHostIntegration = { host, interactions, ownerDeliveries }
    const gateway = new DshHostGateway(host.sessionController, host.workspaceRegistry, store, integration, dshFiles)
    bot = createBot({ config, store, gateway, channels: bindings, log, commands: options.commands, fileStore })
    const workspaceIds = new Set(config.workspaceIds)
    if (host.tools?.register && bindings.length) workspaceIds.add(config.workspaceId)
    const editorFs = config.workspaceIds?.some(id => id !== config.workspaceId) && bindings.length > 0
      ? workspaceEditFileSystem(host) : undefined
    access = integration.access = new HostAccess(host, store, bot.auth, [...workspaceIds], Boolean(editorFs), modeForTask)
    if (workspaceIds.size) {
      if (!host.tools?.register) throw new BotError('WORKSPACE_FILES', '额外工作区需要 DSH 工具注册服务。')
      const registry = { register: host.tools.register.bind(host.tools) }
      disposeWorkspaceTools = registerWorkspaceTools(registry, access, host.workspaceRegistry)
      if (editorFs) disposeWorkspaceEditor = registerWorkspaceEditor(registry, editorFs, host, access, host.workspaceRegistry,
        interactions, bot.router.currentWorkspace.bind(bot.router))
    }
    if (toolRegistry) disposeReader = registerAttachmentReader(toolRegistry, access, bot.application.services.files, nativeFiles)
    log.info('Bot 核心已启动，注册渠道数：' + bindings.length + '。')
    await bot.run(lifetime)
  } finally {
    local.abort()
    clearInterval(fileSweep)
    disposeReader?.()
    disposeWorkspaceEditor?.()
    disposeWorkspaceTools?.()
    access?.close()
    nativeFiles?.close()
    interactions?.close()
    store.close()
  }
}
