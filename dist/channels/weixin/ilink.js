import { randomBytes } from 'node:crypto';
import { BotError } from '../../core/errors.js';
export const DEFAULT_ILINK_BASE_URL = 'https://ilinkai.weixin.qq.com';
export const ILINK_CHANNEL_VERSION = '2.4.6';
export const ILINK_APP_ID = 'bot';
export const ILINK_CLIENT_VERSION = '132102';
export const ILINK_SESSION_EXPIRED_ERRCODE = -14;
export function normalizeBaseUrl(raw) {
    const value = raw?.trim() || DEFAULT_ILINK_BASE_URL;
    let url;
    try {
        url = new URL(value);
    }
    catch {
        throw new BotError('WEIXIN_CONFIG', '微信 iLink 地址不是合法的 URL。');
    }
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
        throw new BotError('WEIXIN_CONFIG', '微信 iLink 地址必须是不含账号密码的 http(s) 地址。');
    }
    return url.toString().replace(/\/+$/u, '');
}
/** X-WECHAT-UIN：随机 uint32 的十进制字符串再做 Base64。 */
export function randomWechatUin() {
    return Buffer.from(String(randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64');
}
const record = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
const text = (value) => typeof value === 'string' && value.trim() ? value : undefined;
function messageList(body) {
    for (const key of ['msgs', 'msg_list', 'messages'])
        if (Array.isArray(body[key]))
            return body[key];
}
/** 统一校验 HTTP 状态、JSON 结构和 iLink 业务码；错误信息不含令牌和响应正文。 */
export function checkIlinkResponse(endpoint, status, body, debug) {
    const object = record(body);
    debug?.({ endpoint, status, keys: object ? Object.keys(object) : [], ret: object?.ret, errcode: object?.errcode,
        qrStatus: typeof object?.status === 'string' ? object.status : undefined,
        messageCount: object ? messageList(object)?.length : undefined });
    if (status < 200 || status >= 300)
        throw new BotError('WEIXIN_HTTP', `微信接口 ${endpoint} 返回 HTTP ${status}。`);
    if (!object)
        throw new BotError('WEIXIN_API_ERROR', `微信接口 ${endpoint} 返回了无法识别的内容。`);
    const codes = [object.errcode, object.ret].filter((value) => typeof value === 'number');
    if (codes.includes(ILINK_SESSION_EXPIRED_ERRCODE)) {
        throw new BotError('WEIXIN_SESSION_EXPIRED', '微信登录态已失效（errcode -14），请重新运行 npm run weixin:login 扫码登录。');
    }
    const failed = codes.find(code => code !== 0);
    if (failed !== undefined)
        throw new BotError('WEIXIN_API_ERROR', `微信接口 ${endpoint} 返回错误码 ${failed}。`);
    return object;
}
/** 把原始 iLink 消息收敛为私聊文字；非用户消息、缺字段或无文字的消息返回 undefined。 */
export function extractInboundText(raw) {
    const message = record(raw);
    if (!message)
        return;
    if (typeof message.message_type === 'number' && message.message_type !== 1)
        return;
    const senderId = text(message.from_user_id);
    const contextToken = text(message.context_token);
    const id = message.message_id ?? message.msg_id ?? message.seq ?? message.client_id;
    const messageId = typeof id === 'string' || typeof id === 'number' ? String(id) : undefined;
    const items = Array.isArray(message.item_list) ? message.item_list : [];
    const content = items.flatMap(item => {
        const entry = record(item);
        return entry?.type === 1 && text(record(entry.text_item)?.text) ? [record(entry.text_item).text] : [];
    }).join('\n').trim();
    if (!senderId || !contextToken || !messageId || !messageId.trim() || !content)
        return;
    const ms = typeof message.create_time_ms === 'number' ? message.create_time_ms
        : typeof message.create_time === 'number' ? message.create_time * 1000 : undefined;
    const receivedAt = ms !== undefined && Number.isFinite(ms) && ms > 0 ? Math.min(ms, Date.now()) : Date.now();
    return { senderId, contextToken, messageId, text: content, receivedAt };
}
/** iLink HTTPS JSON 协议层：无游标、定时器或令牌缓存，便于用假 fetch 单测。 */
export class IlinkApi {
    options;
    baseURL;
    send;
    requestTimeoutMs;
    longPollTimeoutMs;
    constructor(options = {}) {
        this.options = options;
        this.baseURL = normalizeBaseUrl(options.baseURL);
        this.send = options.fetch ?? fetch;
        this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
        this.longPollTimeoutMs = options.longPollTimeoutMs ?? 40_000;
    }
    headers() {
        return {
            'Content-Type': 'application/json',
            AuthorizationType: 'ilink_bot_token',
            ...(this.options.token ? { Authorization: `Bearer ${this.options.token}` } : {}),
            'X-WECHAT-UIN': randomWechatUin(),
            'iLink-App-Id': ILINK_APP_ID,
            'iLink-App-ClientVersion': ILINK_CLIENT_VERSION,
        };
    }
    async request(endpoint, init, signal) {
        const response = await this.send(this.baseURL + endpoint, {
            method: init.method, headers: this.headers(),
            ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
            signal: AbortSignal.any([signal, AbortSignal.timeout(init.timeoutMs ?? this.requestTimeoutMs)]),
        });
        const raw = await response.text();
        let body;
        try {
            body = raw ? JSON.parse(raw) : {};
        }
        catch {
            body = undefined;
        }
        const path = endpoint.split('?')[0];
        return checkIlinkResponse(path, response.status, body, this.options.debugProtocol
            ? info => this.options.log?.info('微信协议调试：' + JSON.stringify(info)) : undefined);
    }
    async getBotQrCode(signal) {
        const body = await this.request('/ilink/bot/get_bot_qrcode?bot_type=3', { method: 'GET' }, signal);
        const qrcode = text(body.qrcode);
        const qrcodeUrl = text(body.qrcode_img_content) ?? text(body.qrcode_url);
        if (!qrcode || !qrcodeUrl)
            throw new BotError('WEIXIN_API_ERROR', '微信接口没有返回二维码。');
        return { qrcode, qrcodeUrl };
    }
    async getQrCodeStatus(qrcode, signal) {
        const body = await this.request('/ilink/bot/get_qrcode_status?qrcode=' + encodeURIComponent(qrcode), { method: 'GET' }, signal);
        const status = body.status;
        if (status !== 'wait' && status !== 'scaned' && status !== 'confirmed' && status !== 'expired') {
            throw new BotError('WEIXIN_API_ERROR', '微信接口返回了未知的扫码状态。');
        }
        if (status !== 'confirmed')
            return { status };
        const botToken = text(body.bot_token);
        const botId = text(body.ilink_bot_id);
        if (!botToken || !botId)
            throw new BotError('WEIXIN_API_ERROR', '扫码已确认，但微信接口没有返回账号凭据。');
        const baseURL = text(body.baseurl) ?? text(body.base_url);
        return { status, botToken, botId, baseURL: baseURL ? normalizeBaseUrl(baseURL) : this.baseURL, userId: text(body.ilink_user_id) };
    }
    async getUpdates(cursor, signal) {
        let body;
        try {
            body = await this.request('/ilink/bot/getupdates', { method: 'POST', timeoutMs: this.longPollTimeoutMs,
                body: { get_updates_buf: cursor, base_info: { channel_version: ILINK_CHANNEL_VERSION } } }, signal);
        }
        catch (error) {
            // 长轮询没有新消息时由本地超时结束；调用方主动取消才向上抛出。
            if (!signal.aborted && error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
                return { messages: [], nextCursor: cursor };
            }
            throw error;
        }
        const messages = (messageList(body) ?? []).flatMap(raw => extractInboundText(raw) ?? []);
        const timeout = body.longpolling_timeout_ms;
        return { messages, nextCursor: text(body.get_updates_buf) ?? cursor,
            ...(typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0 ? { longpollTimeoutMs: timeout } : {}) };
    }
    async sendMessage(input, signal) {
        await this.request('/ilink/bot/sendmessage', { method: 'POST', body: {
                msg: { from_user_id: '', to_user_id: input.toUserId, client_id: input.clientId ?? randomBytes(8).toString('hex'),
                    message_type: 2, message_state: 2, context_token: input.contextToken,
                    item_list: [{ type: 1, text_item: { text: input.text } }] },
                base_info: { channel_version: ILINK_CHANNEL_VERSION },
            } }, signal);
    }
    async getConfig(userId, contextToken, signal) {
        const body = await this.request('/ilink/bot/getconfig', { method: 'POST', body: {
                ilink_user_id: userId, ...(contextToken ? { context_token: contextToken } : {}),
                base_info: { channel_version: ILINK_CHANNEL_VERSION },
            } }, signal);
        return { typingTicket: text(body.typing_ticket) };
    }
    async sendTyping(userId, typingTicket, status, signal) {
        await this.request('/ilink/bot/sendtyping', { method: 'POST', body: {
                ilink_user_id: userId, to_user_id: userId, typing_ticket: typingTicket, status,
                base_info: { channel_version: ILINK_CHANNEL_VERSION },
            } }, signal);
    }
}
