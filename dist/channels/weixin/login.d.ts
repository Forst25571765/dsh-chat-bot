import type { Log } from '../../core/ports/logging.js';
import type { IlinkApi } from './ilink.js';
import type { WeixinCredentials, WeixinLocalStore } from './store.js';
/** 把扫码链接渲染成终端里的紧凑二维码文本。 */
export declare function renderTerminalQr(content: string): string;
export interface LoginWeixinOptions {
    readonly api: Pick<IlinkApi, 'baseURL' | 'getBotQrCode' | 'getQrCodeStatus'>;
    readonly store: Pick<WeixinLocalStore, 'saveCredentials'>;
    readonly signal: AbortSignal;
    readonly log?: Pick<Log, 'info' | 'warn'>;
    readonly renderQr?: (content: string) => string | Promise<string>;
    readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    readonly now?: () => number;
    readonly pollIntervalMs?: number;
    /** 二维码过期后自动换新的次数。 */
    readonly maxRefreshes?: number;
}
/** 扫码登录：展示二维码、轮询确认，成功后把凭据写入本机私有存储。日志不含令牌。 */
export declare function loginWeixin(options: LoginWeixinOptions): Promise<WeixinCredentials>;
