import type { MessageHandler } from '../core/bot.js'

export const echo: MessageHandler = (message, _signal, context) => context?.incomingFiles?.length
  ? '收到附件。请在 DSH 插件模式下发送文档以读取或总结正文。' : `收到：${message.text}`
