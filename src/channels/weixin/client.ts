import { setTimeout as delay } from 'node:timers/promises'
import { BotError } from '../../core/errors.js'
import { errorLabel, type Log } from '../../core/ports/logging.js'
import { IlinkApi, TYPING_CANCEL, TYPING_START } from './ilink.js'
import { toIncomingAttachments, uploadFile } from './media.js'
import { defaultWeixinStoreDir, resolveWeixinToken, WeixinLocalStore } from './store.js'
import type { WeixinClient, WeixinConfig, WeixinReplyTarget, WeixinTextMessage } from './types.js'

export const DEFAULT_WEIXIN_CONTEXT_TTL_MS = 150_000

export interface ClawBotWeixinClientOptions {
  readonly botId: string
  readonly api: Pick<IlinkApi, 'getUpdates' | 'sendMessage' | 'getConfig' | 'sendTyping'> & Partial<Pick<IlinkApi, 'getUploadUrl'>>
  readonly store?: Pick<WeixinLocalStore, 'loadCursor' | 'saveCursor'>
  readonly cdnBaseURL?: string
  readonly mediaFetch?: typeof fetch
  readonly contextTtlMs?: number
  readonly log?: Log
  readonly now?: () => number
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  readonly readyDelayMs?: number
  readonly retryBaseMs?: number
  readonly retryMaxMs?: number
  readonly typingDelayMs?: number
  readonly typingRefreshMs?: number
  readonly typingTicketTtlMs?: number
}

export interface CreateClawBotWeixinClientOptions {
  readonly store?: WeixinLocalStore
  readonly storeDir?: string
  readonly env?: NodeJS.ProcessEnv
  readonly fetch?: typeof fetch
  readonly cdnBaseURL?: string
  readonly mediaFetch?: typeof fetch
  readonly log?: Log
  readonly debugProtocol?: boolean
  readonly contextTtlMs?: number
  readonly now?: () => number
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  readonly readyDelayMs?: number
}

/** 基于 iLink 长轮询的有状态微信客户端：维护游标、新鲜 contextToken 兜底与输入态心跳。 */
export class ClawBotWeixinClient implements WeixinClient {
  readonly sendFile?: WeixinClient['sendFile']
  private readonly botId: string
  private readonly api: ClawBotWeixinClientOptions['api']
  private readonly store?: ClawBotWeixinClientOptions['store']
  private readonly cdnBaseURL?: string
  private readonly mediaFetch?: typeof fetch
  private readonly contextTtlMs: number
  private readonly log?: Log
  private readonly now: () => number
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
  private readonly readyDelayMs: number
  private readonly retryBaseMs: number
  private readonly retryMaxMs: number
  private readonly typingDelayMs: number
  private readonly typingRefreshMs: number
  private readonly typingTicketTtlMs: number

  private readonly latestContexts = new Map<string, { readonly contextToken: string; readonly receivedAt: number }>()
  private readonly typingTickets = new Map<string, { readonly ticket: string; readonly expiresAt: number }>()
  private readonly activeTypings = new Map<string, Set<() => void>>()

  constructor(options: ClawBotWeixinClientOptions) {
    const contextTtlMs = options.contextTtlMs ?? DEFAULT_WEIXIN_CONTEXT_TTL_MS
    if (!Number.isSafeInteger(contextTtlMs) || contextTtlMs <= 0) {
      throw new BotError('WEIXIN_CONFIG', '微信回复上下文有效期必须为正整数。')
    }
    this.botId = options.botId
    this.api = options.api
    this.store = options.store
    this.cdnBaseURL = options.cdnBaseURL
    this.mediaFetch = options.mediaFetch
    if (this.api.getUploadUrl) {
      const upload = { getUploadUrl: this.api.getUploadUrl.bind(this.api) }
      this.sendFile = async (target, transfer, signal) => {
        if (!this.canReply(target, signal)) throw new BotError('REPLY_EXPIRED', '微信回复上下文已过期。')
        this.stopUserTypings(target.userId)
        const file = await uploadFile(transfer, target.userId, upload, signal, this.cdnBaseURL, this.mediaFetch)
        await transfer.validate?.(signal)
        signal.throwIfAborted()
        const contextToken = this.resolveContextToken(target)
        if (!contextToken) throw new BotError('REPLY_EXPIRED', '微信文件上传期间回复上下文已过期。')
        await this.api.sendMessage({ toUserId: target.userId, contextToken, file }, signal)
      }
    }
    this.contextTtlMs = contextTtlMs
    this.log = options.log
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }))
    this.readyDelayMs = options.readyDelayMs ?? 500
    this.retryBaseMs = options.retryBaseMs ?? 1000
    this.retryMaxMs = options.retryMaxMs ?? 30_000
    this.typingDelayMs = options.typingDelayMs ?? 500
    this.typingRefreshMs = options.typingRefreshMs ?? 6_000
    this.typingTicketTtlMs = options.typingTicketTtlMs ?? 20 * 60 * 60 * 1000
  }

  private rememberContext(userId: string, contextToken: string, receivedAt: number): void {
    const existing = this.latestContexts.get(userId)
    if (existing && receivedAt < existing.receivedAt) return
    if (!existing && this.latestContexts.size >= 1024) {
      this.latestContexts.delete(this.latestContexts.keys().next().value!)
    }
    this.latestContexts.set(userId, { contextToken, receivedAt })
  }

  private isFresh(receivedAt: number | undefined, now: number): boolean {
    return receivedAt !== undefined && Number.isFinite(receivedAt) && now - receivedAt >= 0 && now - receivedAt < this.contextTtlMs
  }

  private resolveContextToken(target: WeixinReplyTarget): string | undefined {
    const now = this.now()
    if (target.contextToken && this.isFresh(target.receivedAt, now)) return target.contextToken
    const latest = this.latestContexts.get(target.userId)
    if (latest && this.isFresh(latest.receivedAt, now)) return latest.contextToken
    return undefined
  }

  canReply(target: WeixinReplyTarget, signal: AbortSignal): boolean {
    signal.throwIfAborted()
    return this.resolveContextToken(target) !== undefined
  }

  async listen(receive: (message: WeixinTextMessage) => Promise<void>, signal: AbortSignal, ready?: () => void): Promise<void> {
    if (signal.aborted) return
    let cursor = this.store?.loadCursor(this.botId) ?? ''
    const pending = new Set<Promise<void>>()
    let notified = false
    let failures = 0
    const notifyReady = () => {
      if (notified || signal.aborted) return
      notified = true
      ready?.()
    }
    try {
      while (!signal.aborted) {
        let readyTimer: ReturnType<typeof setTimeout> | undefined
        try {
          if (!notified) {
            readyTimer = setTimeout(notifyReady, this.readyDelayMs)
            readyTimer.unref?.()
          }
          const update = await this.api.getUpdates(cursor, signal)
          clearTimeout(readyTimer)
          failures = 0
          notifyReady()
          for (const message of update.messages) {
            if (signal.aborted) break
            const receivedAt = Math.min(message.receivedAt, this.now())
            this.rememberContext(message.senderId, message.contextToken, receivedAt)
            const incomingFiles = message.attachments?.length
              ? toIncomingAttachments(message.attachments, { cdnBaseURL: this.cdnBaseURL, fetch: this.mediaFetch })
              : undefined
            const incomingFilesFromQuote = message.attachments?.length && message.attachments.every(file => file.fromQuote)
              ? true as const : undefined
            const event: WeixinTextMessage = {
              senderId: message.senderId, messageId: message.messageId, text: message.text, receivedAt,
              ...(message.quotedText ? { quotedText: message.quotedText } : {}),
              ...(message.quotedMessageId ? { quotedMessageId: message.quotedMessageId } : {}),
              ...(incomingFiles ? { incomingFiles } : {}),
              ...(incomingFilesFromQuote ? { incomingFilesFromQuote } : {}),
              replyTarget: { userId: message.senderId, contextToken: message.contextToken, receivedAt },
            }
            const operation = Promise.resolve().then(() => receive(event))
            pending.add(operation)
            void operation.catch(error => this.log?.error('微信入站消息处理失败：' + errorLabel(error)))
              .finally(() => pending.delete(operation))
          }
          if (!signal.aborted && update.nextCursor && update.nextCursor !== cursor) {
            cursor = update.nextCursor
            this.store?.saveCursor(this.botId, cursor)
          }
        } catch (error) {
          clearTimeout(readyTimer)
          if (signal.aborted) break
          if (error instanceof BotError && error.code === 'WEIXIN_SESSION_EXPIRED') {
            this.log?.error('微信登录态已失效（errcode -14），已停止该账号监听，请重新运行 npm run weixin:login 扫码登录。')
            throw error
          }
          notified = false
          failures++
          const backoff = Math.min(this.retryBaseMs * 2 ** Math.min(failures - 1, 6), this.retryMaxMs)
          this.log?.warn('微信长轮询异常，将在重试后恢复：' + errorLabel(error))
          try { await this.sleep(backoff, signal) } catch { if (signal.aborted) break }
        }
      }
    } finally {
      for (const stoppers of this.activeTypings.values()) {
        for (const stop of [...stoppers]) stop()
      }
      await Promise.allSettled(pending)
    }
  }

  private stopUserTypings(userId: string): void {
    const stoppers = this.activeTypings.get(userId)
    if (!stoppers) return
    for (const stop of [...stoppers]) stop()
  }

  async sendText(target: WeixinReplyTarget, text: string, signal: AbortSignal): Promise<string | void> {
    signal.throwIfAborted()
    const contextToken = this.resolveContextToken(target)
    if (!contextToken) {
      throw new BotError('REPLY_EXPIRED', '微信回复上下文已过期，请在原聊天发送新消息或使用 /result 取回结果。')
    }
    this.stopUserTypings(target.userId)
    return this.api.sendMessage({ toUserId: target.userId, text, contextToken }, signal)
  }

  private async typingTicket(userId: string, contextToken: string | undefined, signal: AbortSignal): Promise<string | undefined> {
    const cached = this.typingTickets.get(userId)
    if (cached && this.now() < cached.expiresAt) return cached.ticket
    const result = await this.api.getConfig(userId, contextToken, signal)
    if (!result.typingTicket) return undefined
    this.typingTickets.set(userId, { ticket: result.typingTicket, expiresAt: this.now() + this.typingTicketTtlMs })
    return result.typingTicket
  }

  startTyping(target: WeixinReplyTarget, signal: AbortSignal): () => void {
    if (signal.aborted) return () => {}
    const local = new AbortController()
    const combined = AbortSignal.any([signal, local.signal])
    let stopped = false
    let typingSent = false
    let cancelSent = false
    let ticket: string | undefined
    const sendCancel = () => {
      if (!typingSent || cancelSent || !ticket) return
      cancelSent = true
      void this.api.sendTyping(target.userId, ticket, TYPING_CANCEL, AbortSignal.timeout(3000))
        .catch(error => this.log?.warn('微信取消输入态失败：' + errorLabel(error)))
    }
    const stop = () => {
      if (stopped) return
      stopped = true
      local.abort()
      const set = this.activeTypings.get(target.userId)
      if (set) {
        set.delete(stop)
        if (!set.size) this.activeTypings.delete(target.userId)
      }
      sendCancel()
    }
    let set = this.activeTypings.get(target.userId)
    if (!set) { set = new Set(); this.activeTypings.set(target.userId, set) }
    set.add(stop)
    void (async () => {
      try {
        await this.sleep(this.typingDelayMs, combined)
        if (stopped || signal.aborted) return
        ticket = await this.typingTicket(target.userId, target.contextToken, combined)
        if (!ticket || stopped || signal.aborted) return
        while (!stopped && !signal.aborted) {
          await this.api.sendTyping(target.userId, ticket, TYPING_START, combined)
          typingSent = true
          await this.sleep(this.typingRefreshMs, combined)
        }
      } catch (error) {
        if (!stopped && !signal.aborted) this.log?.warn('微信输入态提示失败：' + errorLabel(error))
      } finally {
        stop()
      }
    })()
    return stop
  }
}

export function createClawBotWeixinClient(config: WeixinConfig, options: CreateClawBotWeixinClientOptions = {}): ClawBotWeixinClient {
  const store = options.store ?? new WeixinLocalStore(options.storeDir ?? defaultWeixinStoreDir(options.env))
  const token = resolveWeixinToken(config, store, options.env)
  const api = new IlinkApi({
    baseURL: config.baseURL, token, fetch: options.fetch, debugProtocol: options.debugProtocol, log: options.log,
  })
  return new ClawBotWeixinClient({
    botId: config.botId, api, store,
    cdnBaseURL: options.cdnBaseURL ?? options.env?.WEIXIN_CDN_BASE_URL,
    mediaFetch: options.mediaFetch ?? options.fetch,
    contextTtlMs: options.contextTtlMs, log: options.log,
    now: options.now, sleep: options.sleep, readyDelayMs: options.readyDelayMs,
  })
}
