import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { BotConfig, LegacyBotConfig, MemoryGrant } from '../core/config.js'
import type { ChannelAccessPolicy } from '../core/contracts.js'
import { readQqConfig } from '../channels/qq/config.js'
import { WeixinLocalStore } from '../channels/weixin/store.js'
import { BotError } from '../core/errors.js'

export interface ChannelDeployment extends ChannelAccessPolicy {
  readonly secretEnv?: string
  readonly baseURL?: string
  readonly tokenRef?: string
  readonly replyTtlMs?: number
}

export function ids(value: string | undefined): string[] {
  const values = [...new Set(value?.split(/[\s,]+/).filter(Boolean) ?? [])]
  if (values.includes('*')) throw new BotError('CONFIG', '请填写明确的用户或群标识，不使用通配符。')
  return values
}

function json<T>(value: string | undefined, fallback: T): T {
  if (!value?.trim()) return fallback
  try { return JSON.parse(value) as T } catch { throw new BotError('CONFIG', '机器人 JSON 配置格式不合法，请检查配置文件。') }
}

function groupMode(value: string | undefined): 'shared' | 'per-user' {
  const mode = value?.trim() || 'shared'
  if (mode !== 'shared' && mode !== 'per-user') throw new BotError('CONFIG', '群会话策略必须为 shared 或 per-user。')
  return mode
}

export function resolveDataDir(env: NodeJS.ProcessEnv): string {
  const value = (key: string) => env[key] ?? env[key.replace(/^CHAT_BOT_/, 'DSH_BOT_')]
  const expand = (path: string) => path === '~' ? homedir() : /^~[/\\]/.test(path) ? join(homedir(), path.slice(2)) : path
  const dshHome = expand(env.DSH_HOME?.trim() || join(homedir(), '.dsh'))
  const dataDir = expand(value('CHAT_BOT_DATA_DIR')?.trim() || join(dshHome, 'plugins', 'dsh-chat-bot'))
  if (!isAbsolute(dataDir)) throw new BotError('CONFIG', '请为 CHAT_BOT_DATA_DIR 使用绝对路径。')
  return dataDir
}

export function readCoreBotConfig(env: NodeJS.ProcessEnv): BotConfig {
  const value = (key: string) => env[key] ?? env[key.replace(/^CHAT_BOT_/, 'DSH_BOT_')]
  const workspaceId = value('CHAT_BOT_WORKSPACE_ID')?.trim()
  if (!workspaceId) throw new BotError('CONFIG', '请设置 CHAT_BOT_WORKSPACE_ID 为允许机器人访问的工作区 ID。')
  const duration = (key: string, fallback: number, min: number, max: number) => {
    const parsed = Number(value(key)?.trim() || fallback)
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new BotError('CONFIG', `请将 ${key} 设置为 ${min} 到 ${max} 之间的整数。`)
    return parsed
  }
  const dataDir = resolveDataDir(env)
  const ownerNative = value('CHAT_BOT_OWNER_NATIVE')?.trim() || '0'
  if (!['0', '1'].includes(ownerNative)) throw new BotError('CONFIG', 'CHAT_BOT_OWNER_NATIVE 请填写 0 或 1。')
  const commands = json<NonNullable<BotConfig['commands']>>(env.CHAT_BOT_COMMANDS, {})
  if (!commands || typeof commands !== 'object' || Array.isArray(commands)
    || (commands.disabled !== undefined && (!Array.isArray(commands.disabled) || commands.disabled.some(id => typeof id !== 'string')))
    || (commands.names !== undefined && (!commands.names || typeof commands.names !== 'object' || Array.isArray(commands.names)
      || Object.values(commands.names).some(name => typeof name !== 'string')))
    || (commands.aliases !== undefined && (!commands.aliases || typeof commands.aliases !== 'object' || Array.isArray(commands.aliases)
      || Object.values(commands.aliases).some(names => !Array.isArray(names) || names.some(name => typeof name !== 'string'))))
    || (commands.access !== undefined && (!commands.access || typeof commands.access !== 'object' || Array.isArray(commands.access)
      || Object.entries(commands.access).some(([id, access]) => !id || !['user', 'admin'].includes(access))))) {
    throw new BotError('CONFIG', '命令配置必须包含合法的 disabled、names、aliases 或 access（user/admin）。')
  }
  const grants = json<readonly MemoryGrant[]>(env.CHAT_BOT_MEMORY_GRANTS, [])
  const history = json<NonNullable<BotConfig['history']>>(value('CHAT_BOT_HISTORY'), {})
  if (!history || typeof history !== 'object' || Array.isArray(history)
    || (history.timeZone !== undefined && (typeof history.timeZone !== 'string' || !history.timeZone))
    || (history.grants !== undefined && (!Array.isArray(history.grants) || history.grants.some(grant =>
      !grant || [grant.platform, grant.accountId, grant.userId].some(id => typeof id !== 'string' || !id || id === '*' || /\s/.test(id))
      || (grant.resume !== undefined && typeof grant.resume !== 'boolean'))))) {
    throw new BotError('CONFIG', 'CHAT_BOT_HISTORY 须使用合法的 timeZone 和分渠道账号的 grants。')
  }
  try { new Intl.DateTimeFormat('en', { timeZone: history.timeZone }).format() }
  catch { throw new BotError('CONFIG', 'CHAT_BOT_HISTORY.timeZone 须为有效时区，例如 Asia/Shanghai。') }
  const files = json<NonNullable<BotConfig['files']>>(env.CHAT_BOT_FILES, {})
  if (!files || typeof files !== 'object' || Array.isArray(files)) throw new BotError('CONFIG', 'CHAT_BOT_FILES 必须是文件预算配置对象。')
  if (!Array.isArray(grants) || grants.some(grant => !grant || !grant.spaceId || !grant.platform || !grant.accountId || !grant.chatId
    || !['direct', 'group'].includes(grant.chatType) || (grant.userIds !== undefined && (!Array.isArray(grant.userIds) || grant.userIds.some((id: unknown) => typeof id !== 'string')))
    || (grant.read !== undefined && typeof grant.read !== 'boolean') || (grant.write !== undefined && typeof grant.write !== 'boolean'))) {
    throw new BotError('CONFIG', '记忆空间授权配置不合法。')
  }
  return {
    id: env.CHAT_BOT_ID?.trim() || 'default', workspaceId, workspaceIds: ids(value('CHAT_BOT_WORKSPACE_IDS')), dataDir,
    presetId: value('CHAT_BOT_PRESET_ID')?.trim() || undefined,
    ownerNative: ownerNative === '1',
    groupSessionMode: groupMode(env.CHAT_BOT_GROUP_SESSION_MODE ?? env.QQ_GROUP_SESSION_MODE),
    timeoutMs: duration('CHAT_BOT_TIMEOUT_MS', 120_000, 1000, 600_000),
    interactionTimeoutMs: duration('CHAT_BOT_INTERACTION_TIMEOUT_MS', 300_000, 1000, 3_600_000),
    recoveryIntervalMs: duration('CHAT_BOT_RECOVERY_INTERVAL_MS', 5000, 100, 60_000),
    commandPrefixes: env.CHAT_BOT_COMMAND_PREFIXES ? env.CHAT_BOT_COMMAND_PREFIXES.split(/[\s,]+/).filter(Boolean) : undefined,
    commands, files, history, memory: { enabled: env.CHAT_BOT_MEMORY_ENABLED !== '0', grants,
      maxItems: duration('CHAT_BOT_MEMORY_MAX_ITEMS', 5, 1, 32),
      maxReferenceBytes: duration('CHAT_BOT_MEMORY_MAX_BYTES', 4096, 256, 12_288) },
  }
}

export function readDshBotConfig(env: NodeJS.ProcessEnv): LegacyBotConfig {
  const core = readCoreBotConfig(env)
  const allowedUserIds = ids(env.QQ_ALLOWED_USER_IDS)
  if (!allowedUserIds.length) throw new BotError('CONFIG', '请设置 QQ_ALLOWED_USER_IDS 为允许使用机器人的稳定用户标识。')
  const ttl = Number(env.QQ_REPLY_TTL_MS?.trim() || 240_000)
  if (!Number.isSafeInteger(ttl) || ttl < 1000 || ttl > 300_000) throw new BotError('CONFIG', '请将 QQ_REPLY_TTL_MS 设置为 1000 到 300000 之间的整数。')
  return { ...core, id: env.CHAT_BOT_ID?.trim(), allowedUserIds, allowedGroupIds: ids(env.QQ_ALLOWED_GROUP_IDS),
    ownerUserId: env.QQ_OWNER_USER_ID?.trim() || (allowedUserIds.length === 1 ? allowedUserIds[0] : undefined),
    adminUserIds: ids(env.QQ_ADMIN_USER_IDS), replyTtlMs: ttl }
}

export function readDeployment(env: NodeJS.ProcessEnv): { config: BotConfig; channels: readonly ChannelDeployment[] } | undefined {
  let channels = json<readonly ChannelDeployment[] | undefined>(env.CHAT_BOT_CHANNELS, undefined)
  if (channels === undefined) {
    const qq = readQqConfig(env)
    const result: ChannelDeployment[] = []
    if (qq) result.push({ platform: 'qq', accountId: qq.appId, allowedUserIds: ids(env.QQ_ALLOWED_USER_IDS),
      ownerUserId: env.QQ_OWNER_USER_ID?.trim(),
      allowedGroupIds: ids(env.QQ_ALLOWED_GROUP_IDS), adminUserIds: ids(env.QQ_ADMIN_USER_IDS),
      groupSessionMode: groupMode(env.QQ_GROUP_SESSION_MODE), replyTtlMs: Number(env.QQ_REPLY_TTL_MS || 240_000) })
    if (env.WEIXIN_ENABLED !== '0') {
      const explicitBotId = env.WEIXIN_BOT_ID?.trim()
      const weixinStore = new WeixinLocalStore(join(resolveDataDir(env), 'weixin'))
      const saved = explicitBotId ? weixinStore.loadCredentials(explicitBotId) : weixinStore.loadDefaultCredentials()
      const botId = explicitBotId || saved?.botId
      if (botId) result.push({
        platform: 'weixin',
        accountId: botId,
        ownerUserId: env.WEIXIN_OWNER_USER_ID?.trim() || saved?.ownerUserId,
        baseURL: env.WEIXIN_BOT_BASE_URL?.trim() || saved?.baseURL,
        tokenRef: env.WEIXIN_BOT_TOKEN_REF?.trim() || (saved ? saved.botId : undefined),
        allowedUserIds: ids(env.WEIXIN_ALLOWED_USER_IDS),
        allowedGroupIds: [],
        adminUserIds: ids(env.WEIXIN_ADMIN_USER_IDS),
        replyTtlMs: env.WEIXIN_REPLY_TTL_MS ? Number(env.WEIXIN_REPLY_TTL_MS) : undefined,
      })
    }
    channels = result
  }
  if (!Array.isArray(channels)) throw new BotError('CONFIG', 'CHAT_BOT_CHANNELS 必须为渠道账号数组。')
  channels = channels.map(channel => ({ ...channel, publicChat: channel?.publicChat ?? env.CHAT_BOT_PUBLIC_CHAT !== '0',
    ownerUserId: channel?.ownerUserId || (Array.isArray(channel?.allowedUserIds) && channel.allowedUserIds.length === 1 ? channel.allowedUserIds[0] : undefined) }))
  const seen = new Set<string>()
  for (const channel of channels) {
    if (!channel || typeof channel.platform !== 'string' || !channel.platform || typeof channel.accountId !== 'string' || !channel.accountId
      || (channel.enabled !== undefined && typeof channel.enabled !== 'boolean')) throw new BotError('CONFIG', '渠道账号身份或启用配置不合法。')
    const key = JSON.stringify([channel.platform, channel.accountId])
    if (seen.has(key)) throw new BotError('CONFIG', '同一渠道账号不能重复注册。')
    seen.add(key)
    if (channel.enabled === false) continue
    if (!Array.isArray(channel.allowedUserIds) || !Array.isArray(channel.allowedGroupIds)
      || typeof channel.publicChat !== 'boolean' || !channel.ownerUserId || typeof channel.ownerUserId !== 'string'
      || /\s/.test(channel.ownerUserId) || channel.ownerUserId === '*'
      || [channel.allowedUserIds, channel.allowedGroupIds, channel.adminUserIds ?? [], channel.permissions ?? []].some(values => !Array.isArray(values)
        || values.some(value => typeof value !== 'string' || !value || value === '*'))
      || (channel.replyTtlMs !== undefined && (!Number.isSafeInteger(channel.replyTtlMs) || channel.replyTtlMs <= 0
        || channel.replyTtlMs > Number.MAX_SAFE_INTEGER - Date.now()
        || (channel.platform === 'qq' && (channel.replyTtlMs < 1000 || channel.replyTtlMs > 300_000))))) {
      throw new BotError('CONFIG', '启用的渠道须设置明确的 ownerUserId（QQ_OWNER_USER_ID / WEIXIN_OWNER_USER_ID），群、权限和回复预算须合法。')
    }
    if (channel.groupSessionMode !== undefined) groupMode(channel.groupSessionMode)
  }
  const active = channels.filter(channel => channel.enabled !== false)
  if (!active.length) return undefined
  const config = readCoreBotConfig(env)
  return { config: { ...config, channels: active }, channels: active }
}
