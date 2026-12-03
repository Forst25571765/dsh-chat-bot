import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BotError } from '../core/errors.js'
import type { ChannelIdentity } from '../core/contracts.js'

const digest = (value: string) => createHash('sha256').update(value).digest('hex')

/** 先关联原 QQ 数据文件；新增渠道不会改变同一逻辑 Bot 的数据库位置。 */
export function resolveBotStorePath(directory: string, botId: string, channels: readonly ChannelIdentity[]): string {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const manifest = join(directory, 'bot-' + digest(botId) + '.json')
  if (!existsSync(manifest)) {
    const legacy = channels.filter(channel => channel.platform === 'qq').map(channel => digest(channel.accountId) + '.sqlite')
      .filter(filename => existsSync(join(directory, filename)))
    if (legacy.length > 1) throw new BotError('STORE_CONFIG', '发现多份旧 QQ 数据库，请明确选择迁移数据，避免合并不同机器人的历史。')
    const record = { botId, file: legacy[0] ?? digest('bot:' + botId) + '.sqlite' }
    try { writeFileSync(manifest, JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  let record: { botId: string; file: string }
  try { record = JSON.parse(readFileSync(manifest, 'utf8')) as typeof record }
  catch { throw new BotError('STORE_CONFIG', '逻辑 Bot 数据文件映射无法读取。') }
  if (record.botId !== botId || !/^[a-f0-9]{64}\.sqlite$/.test(record.file)) throw new BotError('STORE_CONFIG', '逻辑 Bot 数据文件映射不合法。')
  return join(directory, record.file)
}
