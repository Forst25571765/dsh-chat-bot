export { WeixinAdapter, createWeixinAdapter } from './adapter.js';
export type { WeixinAdapterOptions } from './adapter.js';
export type { WeixinConfig, WeixinReplyTarget, WeixinTextMessage, WeixinClient, CreateWeixinAdapter } from './types.js';
export { WeixinLocalStore, defaultWeixinStoreDir, resolveWeixinToken } from './store.js';
export type { WeixinCredentials } from './store.js';
export { IlinkApi, DEFAULT_ILINK_BASE_URL, ILINK_SESSION_EXPIRED_ERRCODE, checkIlinkResponse, extractInboundText, normalizeBaseUrl, randomWechatUin } from './ilink.js';
export type { IlinkApiOptions, IlinkInboundMessage, IlinkQrCode, IlinkQrState, IlinkQrStatus, IlinkUpdatesResult, IlinkDebugInfo } from './ilink.js';
export { loginWeixin, renderTerminalQr } from './login.js';
export type { LoginWeixinOptions } from './login.js';
