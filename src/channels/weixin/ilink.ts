import { randomBytes } from 'node:crypto'
import { BotError } from '../../core/errors.js'
import type { Log } from '../../core/ports/logging.js'

export const DEFAULT_ILINK_BASE_URL = 'https://ilinkai.weixin.qq.com'
export const ILINK_CHANNEL_VERSION = '2.4.6'
export const ILINK_APP_ID = 'bot'
export const ILINK_CLIENT_VERSION = '132102'
export const ILINK_SESSION_EXPIRED_ERRCODE = -14
export const ITEM_TEXT = 1
export const ITEM_IMAGE = 2
export const ITEM_VOICE = 3
export const ITEM_FILE = 4
export const TYPING_START = 1
export const TYPING_CANCEL = 2

export interface IlinkQrCode {
  /** 轮询扫码状态用的票据。 */
  readonly qrcode: string
  /** 需要编码进二维码的内容（微信扫码后跳转的链接）。 */
  readonly qrcodeUrl: string
}

export type IlinkQrState = 'wait' | 'scaned' | 'confirmed' | 'expired'

export interface IlinkQrStatus {
  readonly status: IlinkQrState
  readonly botToken?: string
  readonly botId?: string
  readonly baseURL?: string
  readonly userId?: string
}

export interface IlinkInboundAttachment {
  readonly kind: 'image' | 'file'
  readonly sourceId: string
  readonly fileName?: string
  readonly encryptQueryParam?: string
  readonly fullUrl?: string
  readonly aesKey?: string
  readonly fromQuote?: true
}

export interface IlinkInboundMessage {
  readonly senderId: string
  readonly contextToken: string
  readonly messageId: string
  readonly text: string
  readonly receivedAt: number
  readonly quotedText?: string
  readonly quotedMessageId?: string
  readonly attachments?: readonly IlinkInboundAttachment[]
}

export interface IlinkUpdatesResult {
  readonly messages: readonly IlinkInboundMessage[]
  readonly nextCursor: string
}

export interface IlinkApiOptions {
  readonly baseURL?: string
  /** 扫码登录前的接口不需要令牌。 */
  readonly token?: string
  readonly fetch?: typeof fetch
  /** 只输出接口名、状态码、字段名和错误码，不输出令牌、正文或游标。 */
  readonly debugProtocol?: boolean
  readonly log?: Pick<Log, 'info' | 'warn'>
  readonly requestTimeoutMs?: number
  readonly longPollTimeoutMs?: number
}

export function normalizeBaseUrl(raw?: string): string {
  const value = raw?.trim() || DEFAULT_ILINK_BASE_URL
  let url: URL
  try { url = new URL(value) } catch { throw new BotError('WEIXIN_CONFIG', '微信 iLink 地址不是合法的 URL。') }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
    throw new BotError('WEIXIN_CONFIG', '微信 iLink 地址必须是不含账号密码的 http(s) 地址。')
  }
  return url.toString().replace(/\/+$/u, '')
}

/** X-WECHAT-UIN：随机 uint32 的十进制字符串再做 Base64。 */
export function randomWechatUin(): string {
  return Buffer.from(String(randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64')
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value : undefined

export interface IlinkDebugInfo {
  readonly endpoint: string
  readonly status: number
  readonly keys: readonly string[]
  readonly ret?: unknown
  readonly errcode?: unknown
  readonly qrStatus?: unknown
  readonly messageCount?: number
}

function messageList(body: Record<string, unknown>): unknown[] | undefined {
  for (const key of ['msgs', 'msg_list', 'messages']) if (Array.isArray(body[key])) return body[key] as unknown[]
}

const messageIdFields = new Set(['message_id', 'msg_id', 'seq', 'client_id', 'svr_id'])

// iLink 的 message_id 是 uint64。Node 24 的 JSON.parse 提供舍入前的原始数字文本。
function preserveMessageId(key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value === 'number' && !Number.isSafeInteger(value) && messageIdFields.has(key)) {
    return context?.source ?? value
  }
  return value
}

/** 统一校验 HTTP 状态、JSON 结构和 iLink 业务码；错误信息不含令牌和响应正文。 */
export function checkIlinkResponse(endpoint: string, status: number, body: unknown,
  debug?: (info: IlinkDebugInfo) => void): Record<string, unknown> {
  const object = record(body)
  debug?.({ endpoint, status, keys: object ? Object.keys(object) : [], ret: object?.ret, errcode: object?.errcode,
    qrStatus: typeof object?.status === 'string' ? object.status : undefined,
    messageCount: object ? messageList(object)?.length : undefined })
  if (status < 200 || status >= 300) throw new BotError('WEIXIN_HTTP', `微信接口 ${endpoint} 返回 HTTP ${status}。`)
  if (!object) throw new BotError('WEIXIN_API_ERROR', `微信接口 ${endpoint} 返回了无法识别的内容。`)
  const codes = [object.errcode, object.ret].filter((value): value is number => typeof value === 'number')
  if (codes.includes(ILINK_SESSION_EXPIRED_ERRCODE)) {
    throw new BotError('WEIXIN_SESSION_EXPIRED', '微信登录态已失效（errcode -14），请重新运行 npm run weixin:login 扫码登录。')
  }
  const failed = codes.find(code => code !== 0)
  if (failed !== undefined) throw new BotError('WEIXIN_API_ERROR', `微信接口 ${endpoint} 返回错误码 ${failed}。`)
  return object
}

function extractMediaAttachment(item: Record<string, unknown>, sourceId: string, fromQuote?: true): IlinkInboundAttachment | undefined {
  const kind = item.type === ITEM_IMAGE ? 'image' : item.type === ITEM_FILE ? 'file' : undefined
  if (!kind) return
  const payload = record(kind === 'image' ? item.image_item : item.file_item)
  const media = record(payload?.media)
  const encryptQueryParam = text(media?.encrypt_query_param)
  const fullUrl = text(media?.full_url)
  if (!encryptQueryParam && !fullUrl) return
  const aesKey = kind === 'image' ? (text(payload?.aeskey) ?? text(media?.aes_key)) : (text(media?.aes_key) ?? text(payload?.aeskey))
  const fileName = text(payload?.file_name)
  return {
    kind, sourceId,
    ...(fileName ? { fileName } : {}),
    ...(encryptQueryParam ? { encryptQueryParam } : {}),
    ...(fullUrl ? { fullUrl } : {}),
    ...(aesKey ? { aesKey } : {}),
    ...(fromQuote ? { fromQuote } : {}),
  }
}

// 仅使用服务端消息 ID。客户端生成的 client_id 不一定能用于引用。
function serverMessageId(value: unknown): string | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined
  const id = text(value)?.trim()
  return id && id !== '0' && id.length <= 128 && !/\s/u.test(id) ? id : undefined
}

function capQuoteText(value: string): string {
  const trimmed = value.trim()
  const chars = Array.from(trimmed)
  return chars.length > 1000 ? chars.slice(0, 1000).join('') + '…' : trimmed
}

/** 把原始 iLink 消息收敛为私聊文字（含语音转写）、引用文本与图片/文件附件；不做命令分类。 */
export function extractInboundMessage(raw: unknown): IlinkInboundMessage | undefined {
  const message = record(raw)
  if (!message) return
  if (typeof message.message_type === 'number' && message.message_type !== 1) return
  const senderId = text(message.from_user_id)
  const contextToken = text(message.context_token)
  const id = message.message_id ?? message.msg_id ?? message.seq ?? message.client_id
  const messageId = typeof id === 'string' || typeof id === 'number' ? String(id) : undefined
  const items = Array.isArray(message.item_list) ? message.item_list : []
  const textParts: string[] = []
  const directAttachments: IlinkInboundAttachment[] = []
  const quotedParts: string[] = []
  const quotedAttachments: IlinkInboundAttachment[] = []
  const quotedIds = new Set<string>()
  let hasRef = false
  const collectRef = (refRaw: unknown) => {
    const ref = record(refRaw)
    if (!ref) return
    hasRef = true
    const refItem = record(ref.message_item)
    const quotedId = serverMessageId(ref.svr_id) ?? serverMessageId(refItem?.msg_id)
    if (quotedId) quotedIds.add(quotedId)
    let matchedMedia = false
    if (refItem) {
      if (refItem.type === ITEM_TEXT) {
        const quoted = text(record(refItem.text_item)?.text)
        if (quoted) quotedParts.push(quoted)
      } else if (refItem.type === ITEM_VOICE) {
        const quoted = text(record(refItem.voice_item)?.text)
        if (quoted) quotedParts.push(quoted)
      } else if (refItem.type === ITEM_IMAGE || refItem.type === ITEM_FILE) {
        const attachment = extractMediaAttachment(refItem, 'quote-' + (quotedAttachments.length + 1), true)
        if (attachment) { quotedAttachments.push(attachment); matchedMedia = true }
      }
    }
    if (!quotedParts.length && !matchedMedia) {
      const title = text(ref.title)
      if (title) quotedParts.push(title)
    }
  }
  for (const item of items) {
    const entry = record(item)
    if (!entry) continue
    if (entry.type === ITEM_TEXT) {
      const content = text(record(entry.text_item)?.text)
      if (content) textParts.push(content)
    } else if (entry.type === ITEM_VOICE) {
      const content = text(record(entry.voice_item)?.text)
      if (content) textParts.push(content)
    } else if (entry.type === ITEM_IMAGE || entry.type === ITEM_FILE) {
      const attachment = extractMediaAttachment(entry, 'part-' + (directAttachments.length + 1))
      if (attachment) directAttachments.push(attachment)
    }
    if (entry.ref_msg !== undefined) collectRef(entry.ref_msg)
  }
  if (!hasRef && message.ref_msg !== undefined) collectRef(message.ref_msg)
  const attachments = directAttachments.length ? directAttachments : quotedAttachments
  const quotedText = quotedParts.length ? capQuoteText(quotedParts.join('\n')) : undefined
  const body = textParts.join('\n').trim()
  if (!senderId || !contextToken || !messageId || !messageId.trim() || (!body && !quotedText && !attachments.length)) return
  const ms = typeof message.create_time_ms === 'number' ? message.create_time_ms
    : typeof message.create_time === 'number' ? message.create_time * 1000 : undefined
  const receivedAt = ms !== undefined && Number.isFinite(ms) && ms > 0 ? Math.min(ms, Date.now()) : Date.now()
  return {
    senderId, contextToken, messageId, text: body, receivedAt,
    ...(quotedText ? { quotedText } : {}),
    ...(quotedIds.size === 1 ? { quotedMessageId: [...quotedIds][0] } : {}),
    ...(attachments.length ? { attachments } : {}),
  }
}

/** iLink HTTPS JSON 协议层：无游标、定时器或令牌缓存，便于用假 fetch 单测。 */
export class IlinkApi {
  readonly baseURL: string
  private readonly send: typeof fetch
  private readonly requestTimeoutMs: number
  private readonly longPollTimeoutMs: number

  constructor(private readonly options: IlinkApiOptions = {}) {
    this.baseURL = normalizeBaseUrl(options.baseURL)
    this.send = options.fetch ?? fetch
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000
    this.longPollTimeoutMs = options.longPollTimeoutMs ?? 40_000
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      AuthorizationType: 'ilink_bot_token',
      ...(this.options.token ? { Authorization: `Bearer ${this.options.token}` } : {}),
      'X-WECHAT-UIN': randomWechatUin(),
      'iLink-App-Id': ILINK_APP_ID,
      'iLink-App-ClientVersion': ILINK_CLIENT_VERSION,
    }
  }

  private async request(endpoint: string, init: { method: 'GET' | 'POST'; body?: unknown; timeoutMs?: number },
    signal: AbortSignal): Promise<Record<string, unknown>> {
    const response = await this.send(this.baseURL + endpoint, {
      method: init.method, headers: this.headers(),
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(init.timeoutMs ?? this.requestTimeoutMs)]),
    })
    const raw = await response.text()
    let body: unknown
    try { body = raw ? JSON.parse(raw, preserveMessageId) : {} } catch { body = undefined }
    const path = endpoint.split('?')[0]!
    return checkIlinkResponse(path, response.status, body, this.options.debugProtocol
      ? info => this.options.log?.info('微信协议调试：' + JSON.stringify(info)) : undefined)
  }

  async getBotQrCode(signal: AbortSignal): Promise<IlinkQrCode> {
    const body = await this.request('/ilink/bot/get_bot_qrcode?bot_type=3', { method: 'GET' }, signal)
    const qrcode = text(body.qrcode)
    const qrcodeUrl = text(body.qrcode_img_content) ?? text(body.qrcode_url)
    if (!qrcode || !qrcodeUrl) throw new BotError('WEIXIN_API_ERROR', '微信接口没有返回二维码。')
    return { qrcode, qrcodeUrl }
  }

  async getQrCodeStatus(qrcode: string, signal: AbortSignal): Promise<IlinkQrStatus> {
    const body = await this.request('/ilink/bot/get_qrcode_status?qrcode=' + encodeURIComponent(qrcode), { method: 'GET' }, signal)
    const status = body.status
    if (status !== 'wait' && status !== 'scaned' && status !== 'confirmed' && status !== 'expired') {
      throw new BotError('WEIXIN_API_ERROR', '微信接口返回了未知的扫码状态。')
    }
    if (status !== 'confirmed') return { status }
    const botToken = text(body.bot_token)
    const botId = text(body.ilink_bot_id)
    if (!botToken || !botId) throw new BotError('WEIXIN_API_ERROR', '扫码已确认，但微信接口没有返回账号凭据。')
    const baseURL = text(body.baseurl) ?? text(body.base_url)
    return { status, botToken, botId, baseURL: baseURL ? normalizeBaseUrl(baseURL) : this.baseURL, userId: text(body.ilink_user_id) }
  }

  async getUpdates(cursor: string, signal: AbortSignal): Promise<IlinkUpdatesResult> {
    let body: Record<string, unknown>
    try {
      body = await this.request('/ilink/bot/getupdates', { method: 'POST', timeoutMs: this.longPollTimeoutMs,
        body: { get_updates_buf: cursor, base_info: { channel_version: ILINK_CHANNEL_VERSION } } }, signal)
    } catch (error) {
      // 长轮询没有新消息时由本地超时结束；调用方主动取消才向上抛出。
      if (!signal.aborted && error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        return { messages: [], nextCursor: cursor }
      }
      throw error
    }
    const messages = (messageList(body) ?? []).flatMap(raw => extractInboundMessage(raw) ?? [])
    return { messages, nextCursor: text(body.get_updates_buf) ?? cursor }
  }

  async getUploadUrl(input: { filekey: string; to_user_id: string; rawsize: number; rawfilemd5: string; filesize: number;
    aeskey: string }, signal: AbortSignal): Promise<{ fullUrl?: string; param?: string }> {
    const result = await this.request('/ilink/bot/getuploadurl', { method: 'POST', body: {
      ...input, media_type: 3, no_need_thumb: true, base_info: { channel_version: ILINK_CHANNEL_VERSION },
    } }, signal)
    return { fullUrl: text(result.upload_full_url), param: text(result.upload_param) }
  }

  async sendMessage(input: { toUserId: string; contextToken: string; clientId?: string } & (
    { text: string } | { file: { name: string; rawSize: number; downloadParam: string; aesKeyHex: string } }
  ), signal: AbortSignal): Promise<string | void> {
    const item = 'text' in input ? { type: ITEM_TEXT, text_item: { text: input.text } } : {
      type: ITEM_FILE, file_item: { file_name: input.file.name, len: String(input.file.rawSize),
        media: { encrypt_query_param: input.file.downloadParam, aes_key: Buffer.from(input.file.aesKeyHex).toString('base64'), encrypt_type: 1 } },
    }
    const sent = await this.request('/ilink/bot/sendmessage', { method: 'POST', body: {
      msg: { from_user_id: '', to_user_id: input.toUserId, client_id: input.clientId ?? randomBytes(8).toString('hex'),
        message_type: 2, message_state: 2, context_token: input.contextToken,
        item_list: [item] },
      base_info: { channel_version: ILINK_CHANNEL_VERSION },
    } }, signal)
    return serverMessageId(sent.message_id)
  }

  async getConfig(userId: string, contextToken: string | undefined, signal: AbortSignal): Promise<{ typingTicket?: string }> {
    const body = await this.request('/ilink/bot/getconfig', { method: 'POST', body: {
      ilink_user_id: userId, ...(contextToken ? { context_token: contextToken } : {}),
      base_info: { channel_version: ILINK_CHANNEL_VERSION },
    } }, signal)
    return { typingTicket: text(body.typing_ticket) }
  }

  async sendTyping(userId: string, typingTicket: string, status: typeof TYPING_START | typeof TYPING_CANCEL, signal: AbortSignal): Promise<void> {
    await this.request('/ilink/bot/sendtyping', { method: 'POST', body: {
      ilink_user_id: userId, to_user_id: userId, typing_ticket: typingTicket, status,
      base_info: { channel_version: ILINK_CHANNEL_VERSION },
    } }, signal)
  }
}
