import type { QqConfig } from './types.js'

export function readQqConfig(env: NodeJS.ProcessEnv): QqConfig | undefined {
  const appId = env.QQ_BOT_APP_ID?.trim()
  const appSecret = env.QQ_BOT_APP_SECRET?.trim()
  if (!appId && !appSecret) return undefined
  if (!appId || !appSecret) throw new Error('请同时设置 QQ_BOT_APP_ID 和 QQ_BOT_APP_SECRET。')
  return { appId, appSecret }
}
