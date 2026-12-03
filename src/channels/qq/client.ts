import type { QqClient, QqConfig } from './types.js'

export async function createQqClient(config: QqConfig): Promise<QqClient> {
  // 只在真正连接 QQ 时加载 SDK，独立的消息处理器和其他渠道不依赖它。
  const { QQBot } = await import('@tencent-connect/qqbot-nodejs')
  return new QQBot({ ...config, transport: 'websocket' })
}
