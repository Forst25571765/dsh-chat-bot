import { errorLabel, type Log } from './core/ports/logging.js'
import { readDeployment } from './runtime/config.js'
import { startDshBot, type DshBotHost, type WeixinClientFactory, type ChannelFactory } from './runtime/create-bot.js'
import type { CommandDefinition } from './core/commands/registry.js'
import type { CommandContext } from './core/commands/types.js'
import { BotError } from './core/errors.js'
import type { FileStore } from './core/ports/files.js'
import type { DshFileBridge } from './host/dsh-files.js'

export const name = 'dsh-chat-bot'
export const inject = ['sessionController', 'workspaceRegistry', 'agents', 'tools']

interface PluginContext extends DshBotHost {
  readonly logger: Log
  get?(name: string): unknown
  effect(setup: () => () => Promise<void>): unknown
}

export function apply(ctx: PluginContext): void {
  const deployment = readDeployment(process.env)
  if (!deployment) {
    ctx.logger.info('dsh-chat-bot 已加载；配置并启用至少一个渠道账号后重启。')
    return
  }
  ctx.effect(() => {
    const controller = new AbortController()
    const weixin = ctx.get?.('weixinClientFactory')
    const factories = ctx.get?.('botChannelFactories')
    const commands = ctx.get?.('botCommands')
    const fileStore = ctx.get?.('botFileStore')
    const dshFiles = ctx.get?.('dshFileBridge')
    const running = startDshBot(deployment.config, deployment.channels, ctx, controller.signal, ctx.logger, {
      weixinClientFactory: typeof weixin === 'function' ? weixin as WeixinClientFactory : undefined,
      factories: factories && typeof factories === 'object' ? factories as Record<string, ChannelFactory> : undefined,
      commands: Array.isArray(commands) ? commands as CommandDefinition<CommandContext>[] : undefined,
      fileStore: fileStore && typeof fileStore === 'object' ? fileStore as FileStore : undefined,
      dshFiles: dshFiles && typeof dshFiles === 'object' ? dshFiles as DshFileBridge : undefined,
    }).catch(error => {
      if (!controller.signal.aborted) ctx.logger.error('机器人启动或连接失败：' + (error instanceof BotError ? error.message : errorLabel(error)))
    })
    return async () => { controller.abort(); await running }
  })
}
