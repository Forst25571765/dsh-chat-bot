import { runBot, type MessageHandler, type BotRunOptions } from '../core/bot.js'
import { createQqClient, QqAdapter, type QqConfig } from '../channels/qq/index.js'
import type { Log } from '../core/ports/logging.js'
import { echo } from '../handlers/echo.js'
import type { LegacyBotConfig } from '../core/config.js'
import { startDshBot, type DshBotHost } from '../runtime/create-bot.js'
export { readQqConfig } from '../channels/qq/config.js'
export { startDshBot, createBot } from '../runtime/create-bot.js'

export async function startQq(config: QqConfig, signal: AbortSignal, log: Log, handler: MessageHandler = echo,
  options: BotRunOptions & { logIdentities?: boolean } = {}): Promise<void> {
  if (signal.aborted) return
  const client = await createQqClient(config)
  await runBot(new QqAdapter(config.appId, client, log, options.logIdentities), handler, signal, options)
}

/** 兼容旧 QQ 启动调用，核心和存储由统一运行时创建。 */
export async function startDshQq(qq: QqConfig, config: LegacyBotConfig, host: DshBotHost, signal: AbortSignal, log: Log): Promise<void> {
  await startDshBot(config, [{ platform: 'qq', accountId: qq.appId, allowedUserIds: config.allowedUserIds,
    allowedGroupIds: config.allowedGroupIds, adminUserIds: config.adminUserIds, ownerUserId: config.ownerUserId,
    groupSessionMode: config.groupSessionMode, replyTtlMs: config.replyTtlMs }], host, signal, log,
  { env: { QQ_BOT_APP_SECRET: qq.appSecret } })
}
