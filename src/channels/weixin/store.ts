import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { BotError } from '../../core/errors.js'
import type { WeixinConfig } from './types.js'

/** 扫码绑定后保存的账号凭据；botToken 只存在于本机私有文件。 */
export interface WeixinCredentials {
  readonly botId: string
  readonly baseURL: string
  readonly botToken: string
  /** 扫码的微信用户在 iLink 中的标识，可作为 Bot 主人 ID 的默认值。 */
  readonly ownerUserId?: string
  readonly savedAt: number
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT'

/** 临时文件加原子重命名，文件权限 0o600、目录权限 0o700。 */
function writePrivateJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const temporary = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(data) + '\n', { mode: 0o600 })
    renameSync(temporary, filePath)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

function readJson(filePath: string, code: string, label: string): Record<string, unknown> | undefined {
  let text: string
  try { text = readFileSync(filePath, 'utf8') }
  catch (error) {
    if (isMissing(error)) return undefined
    throw new BotError(code, `${label}无法读取。`)
  }
  try {
    const value = JSON.parse(text) as unknown
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch { /* 统一按损坏处理 */ }
  throw new BotError(code, `${label}已损坏，请重新运行 npm run weixin:login。`)
}

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0

/** 账号隔离的私有存储：凭据按 botId 摘要命名，游标与凭据分文件保存。 */
export class WeixinLocalStore {
  constructor(readonly rootDir: string) {}

  private file(kind: 'account' | 'cursor', botId: string): string {
    return join(this.rootDir, `${kind}-${digest(botId)}.json`)
  }

  saveCredentials(credentials: WeixinCredentials): void {
    const { botId, baseURL, botToken, ownerUserId, savedAt } = credentials
    if (!nonEmpty(botId) || !nonEmpty(baseURL) || !nonEmpty(botToken) || !Number.isFinite(savedAt)
      || (ownerUserId !== undefined && !nonEmpty(ownerUserId))) {
      throw new BotError('WEIXIN_CREDENTIALS', '微信凭据缺少账号、地址或令牌。')
    }
    writePrivateJson(this.file('account', botId), { botId, baseURL, botToken, ...(ownerUserId ? { ownerUserId } : {}), savedAt })
    writePrivateJson(join(this.rootDir, 'default.json'), { botId })
  }

  loadCredentials(botId: string): WeixinCredentials | undefined {
    if (!nonEmpty(botId)) return undefined
    const record = readJson(this.file('account', botId), 'WEIXIN_CREDENTIALS', '微信凭据文件')
    if (!record) return undefined
    if (record.botId !== botId || !nonEmpty(record.baseURL) || !nonEmpty(record.botToken) || !Number.isFinite(record.savedAt)
      || (record.ownerUserId !== undefined && !nonEmpty(record.ownerUserId))) {
      throw new BotError('WEIXIN_CREDENTIALS', '微信凭据文件已损坏，请重新运行 npm run weixin:login。')
    }
    return { botId, baseURL: record.baseURL, botToken: record.botToken,
      ...(record.ownerUserId ? { ownerUserId: record.ownerUserId as string } : {}), savedAt: record.savedAt as number }
  }

  loadDefaultCredentials(): WeixinCredentials | undefined {
    const record = readJson(join(this.rootDir, 'default.json'), 'WEIXIN_CREDENTIALS', '默认微信账号记录')
    if (!record) return undefined
    if (!nonEmpty(record.botId)) throw new BotError('WEIXIN_CREDENTIALS', '默认微信账号记录已损坏，请重新运行 npm run weixin:login。')
    return this.loadCredentials(record.botId)
  }

  loadCursor(botId: string): string {
    const record = readJson(this.file('cursor', botId), 'WEIXIN_CURSOR', '微信同步游标文件')
    if (!record) return ''
    if (record.botId !== botId || typeof record.cursor !== 'string') {
      throw new BotError('WEIXIN_CURSOR', '微信同步游标文件已损坏，请删除该游标文件后重试。')
    }
    return record.cursor
  }

  saveCursor(botId: string, cursor: string): void {
    if (!nonEmpty(botId)) throw new BotError('WEIXIN_CURSOR', '保存微信同步游标需要账号 ID。')
    writePrivateJson(this.file('cursor', botId), { botId, cursor, updatedAt: Date.now() })
  }
}

/** 与 runtime/config.ts 相同的数据目录规则，微信私有文件放在其 weixin 子目录。 */
export function defaultWeixinStoreDir(env: NodeJS.ProcessEnv = process.env): string {
  const value = (key: string) => env[key] ?? env[key.replace(/^CHAT_BOT_/, 'DSH_BOT_')]
  const expand = (path: string) => path === '~' ? homedir() : /^~[/\\]/.test(path) ? join(homedir(), path.slice(2)) : path
  const dshHome = expand(env.DSH_HOME?.trim() || join(homedir(), '.dsh'))
  const dataDir = expand(value('CHAT_BOT_DATA_DIR')?.trim() || join(dshHome, 'plugins', 'dsh-chat-bot'))
  if (!isAbsolute(dataDir)) throw new BotError('CONFIG', '请为 CHAT_BOT_DATA_DIR 使用绝对路径。')
  return join(dataDir, 'weixin')
}

/** 令牌查找顺序：以 tokenRef 命名的环境变量优先（覆盖本地文件），其次按 tokenRef 或 botId 查本地凭据。 */
export function resolveWeixinToken(config: Pick<WeixinConfig, 'botId' | 'tokenRef'>,
  store?: Pick<WeixinLocalStore, 'loadCredentials'>, env: NodeJS.ProcessEnv = process.env): string {
  const token = (config.tokenRef ? env[config.tokenRef]?.trim() : undefined)
    || (config.tokenRef ? store?.loadCredentials(config.tokenRef)?.botToken : undefined)
    || store?.loadCredentials(config.botId)?.botToken
  if (!token) throw new BotError('WEIXIN_TOKEN', '未找到微信 Bot 凭据，请先运行 npm run weixin:login 扫码登录，或配置对应环境变量。')
  return token
}
