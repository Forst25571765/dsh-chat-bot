import { setTimeout as delay } from 'node:timers/promises'
import { BotError } from './core/errors.js'
import { runBot } from './core/bot.js'
import { errorLabel } from './core/ports/logging.js'
import { echo } from './handlers/echo.js'
import { DEFAULT_ILINK_BASE_URL } from './channels/weixin/ilink.js'
import { createClawBotWeixinClient, DEFAULT_WEIXIN_CONTEXT_TTL_MS } from './channels/weixin/client.js'
import { createWeixinAdapter } from './channels/weixin/adapter.js'
import { defaultWeixinStoreDir, WeixinLocalStore } from './channels/weixin/store.js'

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (!raw?.trim()) return fallback
  const value = Number(raw.trim())
  if (!Number.isSafeInteger(value) || value <= 0) throw new BotError('CONFIG', `请将 ${name} 设置为正整数。`)
  return value
}

function parseNonNegativeInt(raw: string | undefined, fallback: number, name: string): number {
  if (!raw?.trim()) return fallback
  const value = Number(raw.trim())
  if (!Number.isSafeInteger(value) || value < 0) throw new BotError('CONFIG', `请将 ${name} 设置为非负整数。`)
  return value
}

const controller = new AbortController()
const stop = () => controller.abort()
process.once('SIGINT', stop)
process.once('SIGTERM', stop)

try {
  const store = new WeixinLocalStore(defaultWeixinStoreDir(process.env))
  const explicitBotId = process.env.WEIXIN_BOT_ID?.trim()
  const saved = explicitBotId ? store.loadCredentials(explicitBotId) : store.loadDefaultCredentials()
  const botId = explicitBotId || saved?.botId
  if (!botId) {
    throw new BotError('WEIXIN_CREDENTIALS', '未找到已绑定的微信账号，请先运行 npm run weixin:login 扫码登录。')
  }
  const baseURL = process.env.WEIXIN_BOT_BASE_URL?.trim() || saved?.baseURL || DEFAULT_ILINK_BASE_URL
  const tokenRef = process.env.WEIXIN_BOT_TOKEN_REF?.trim() || botId
  const contextTtlMs = parsePositiveInt(process.env.WEIXIN_REPLY_TTL_MS, DEFAULT_WEIXIN_CONTEXT_TTL_MS, 'WEIXIN_REPLY_TTL_MS')
  const echoDelayMs = parseNonNegativeInt(process.env.WEIXIN_ECHO_DELAY_MS, 0, 'WEIXIN_ECHO_DELAY_MS')
  const client = createClawBotWeixinClient(
    { botId, baseURL, tokenRef },
    { store, cdnBaseURL: process.env.WEIXIN_CDN_BASE_URL, contextTtlMs, debugProtocol: process.env.WEIXIN_DEBUG_PROTOCOL === '1', log: console },
  )
  const adapter = createWeixinAdapter({ botId, baseURL, tokenRef }, client, { log: console })
  await runBot(
    adapter,
    async (message, signal, context) => {
      console.log('微信收到消息：' + JSON.stringify({ botId: message.botId, senderId: message.senderId, messageId: message.messageId }))
      if (echoDelayMs > 0) await delay(echoDelayMs, undefined, { signal })
      return echo(message, signal, context)
    },
    controller.signal,
    { ready: () => console.log('微信机器人已就绪，正在监听私聊消息。') },
  )
} catch (error) {
  if (!controller.signal.aborted) {
    console.error('微信 echo 运行失败：' + (error instanceof BotError ? error.message : errorLabel(error)))
    process.exitCode = 1
  }
} finally {
  process.off('SIGINT', stop)
  process.off('SIGTERM', stop)
}
