import { setTimeout as delay } from 'node:timers/promises'
import qrcode from 'qrcode-terminal'
import { BotError } from '../../core/errors.js'
import type { Log } from '../../core/ports/logging.js'
import type { IlinkApi } from './ilink.js'
import type { WeixinCredentials, WeixinLocalStore } from './store.js'

/** 把扫码链接渲染成终端里的紧凑二维码文本。 */
export function renderTerminalQr(content: string): string {
  let output = ''
  qrcode.generate(content, { small: true }, rendered => { output = rendered })
  return output
}

export interface LoginWeixinOptions {
  readonly api: Pick<IlinkApi, 'baseURL' | 'getBotQrCode' | 'getQrCodeStatus'>
  readonly store: Pick<WeixinLocalStore, 'saveCredentials'>
  readonly signal: AbortSignal
  readonly log?: Pick<Log, 'info' | 'warn'>
  readonly renderQr?: (content: string) => string | Promise<string>
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  readonly now?: () => number
  readonly pollIntervalMs?: number
  /** 二维码过期后自动换新的次数。 */
  readonly maxRefreshes?: number
}

/** 扫码登录：展示二维码、轮询确认，成功后把凭据写入本机私有存储。日志不含令牌。 */
export async function loginWeixin(options: LoginWeixinOptions): Promise<WeixinCredentials> {
  const { api, store, signal, log } = options
  const render = options.renderQr ?? renderTerminalQr
  const sleep = options.sleep ?? ((ms, wake) => delay(ms, undefined, { signal: wake }))
  const interval = options.pollIntervalMs ?? 1500
  const maxRefreshes = options.maxRefreshes ?? 3
  for (let refreshes = 0; ; refreshes++) {
    signal.throwIfAborted()
    const qr = await api.getBotQrCode(signal)
    log?.info('请使用微信扫描下方二维码，并在手机上确认登录：\n' + await render(qr.qrcodeUrl))
    log?.info('终端无法显示二维码时，可在手机浏览器打开：' + qr.qrcodeUrl)
    let scanned = false
    for (;;) {
      signal.throwIfAborted()
      const status = await api.getQrCodeStatus(qr.qrcode, signal)
      if (status.status === 'confirmed') {
        const credentials: WeixinCredentials = { botId: status.botId!, baseURL: status.baseURL ?? api.baseURL, botToken: status.botToken!,
          ...(status.userId ? { ownerUserId: status.userId } : {}), savedAt: (options.now ?? Date.now)() }
        store.saveCredentials(credentials)
        return credentials
      }
      if (status.status === 'expired') break
      if (status.status === 'scaned' && !scanned) { scanned = true; log?.info('已扫码，请在手机上点击确认。') }
      await sleep(interval, signal)
    }
    if (refreshes >= maxRefreshes) throw new BotError('WEIXIN_LOGIN_EXPIRED', '二维码多次过期，请重新运行 npm run weixin:login。')
    log?.warn('二维码已过期，正在换新的二维码。')
  }
}
