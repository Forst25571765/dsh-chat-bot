import type { Log } from '../../core/ports/logging.js';
export declare const DEFAULT_ILINK_BASE_URL = "https://ilinkai.weixin.qq.com";
export declare const ILINK_CHANNEL_VERSION = "2.4.6";
export declare const ILINK_APP_ID = "bot";
export declare const ILINK_CLIENT_VERSION = "132102";
export declare const ILINK_SESSION_EXPIRED_ERRCODE = -14;
export interface IlinkQrCode {
    /** 轮询扫码状态用的票据。 */
    readonly qrcode: string;
    /** 需要编码进二维码的内容（微信扫码后跳转的链接）。 */
    readonly qrcodeUrl: string;
}
export type IlinkQrState = 'wait' | 'scaned' | 'confirmed' | 'expired';
export interface IlinkQrStatus {
    readonly status: IlinkQrState;
    readonly botToken?: string;
    readonly botId?: string;
    readonly baseURL?: string;
    readonly userId?: string;
}
export interface IlinkInboundMessage {
    readonly senderId: string;
    readonly contextToken: string;
    readonly messageId: string;
    readonly text: string;
    readonly receivedAt: number;
}
export interface IlinkUpdatesResult {
    readonly messages: readonly IlinkInboundMessage[];
    readonly nextCursor: string;
    readonly longpollTimeoutMs?: number;
}
export interface IlinkApiOptions {
    readonly baseURL?: string;
    /** 扫码登录前的接口不需要令牌。 */
    readonly token?: string;
    readonly fetch?: typeof fetch;
    /** 只输出接口名、状态码、字段名和错误码，不输出令牌、正文或游标。 */
    readonly debugProtocol?: boolean;
    readonly log?: Pick<Log, 'info' | 'warn'>;
    readonly requestTimeoutMs?: number;
    readonly longPollTimeoutMs?: number;
}
export declare function normalizeBaseUrl(raw?: string): string;
/** X-WECHAT-UIN：随机 uint32 的十进制字符串再做 Base64。 */
export declare function randomWechatUin(): string;
export interface IlinkDebugInfo {
    readonly endpoint: string;
    readonly status: number;
    readonly keys: readonly string[];
    readonly ret?: unknown;
    readonly errcode?: unknown;
    readonly qrStatus?: unknown;
    readonly messageCount?: number;
}
/** 统一校验 HTTP 状态、JSON 结构和 iLink 业务码；错误信息不含令牌和响应正文。 */
export declare function checkIlinkResponse(endpoint: string, status: number, body: unknown, debug?: (info: IlinkDebugInfo) => void): Record<string, unknown>;
/** 把原始 iLink 消息收敛为私聊文字；非用户消息、缺字段或无文字的消息返回 undefined。 */
export declare function extractInboundText(raw: unknown): IlinkInboundMessage | undefined;
/** iLink HTTPS JSON 协议层：无游标、定时器或令牌缓存，便于用假 fetch 单测。 */
export declare class IlinkApi {
    private readonly options;
    readonly baseURL: string;
    private readonly send;
    private readonly requestTimeoutMs;
    private readonly longPollTimeoutMs;
    constructor(options?: IlinkApiOptions);
    private headers;
    private request;
    getBotQrCode(signal: AbortSignal): Promise<IlinkQrCode>;
    getQrCodeStatus(qrcode: string, signal: AbortSignal): Promise<IlinkQrStatus>;
    getUpdates(cursor: string, signal: AbortSignal): Promise<IlinkUpdatesResult>;
    sendMessage(input: {
        toUserId: string;
        text: string;
        contextToken: string;
        clientId?: string;
    }, signal: AbortSignal): Promise<void>;
    getConfig(userId: string, contextToken: string | undefined, signal: AbortSignal): Promise<{
        typingTicket?: string;
    }>;
    sendTyping(userId: string, typingTicket: string, status: 1 | 2, signal: AbortSignal): Promise<void>;
}
