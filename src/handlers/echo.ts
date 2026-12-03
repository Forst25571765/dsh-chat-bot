import type { MessageHandler } from '../core/bot.js'

export const echo: MessageHandler = (message) => `收到：${message.text}`
