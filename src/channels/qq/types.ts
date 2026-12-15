import type { QQBot } from '@tencent-connect/qqbot-nodejs'

export interface QqConfig {
  appId: string
  appSecret: string
}

export type QqClient = Pick<QQBot, 'on' | 'off' | 'start' | 'sendText'> & Partial<Pick<QQBot, 'sendFile'>>
