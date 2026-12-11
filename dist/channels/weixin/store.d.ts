import type { WeixinConfig } from './types.js';
/** 扫码绑定后保存的账号凭据；botToken 只存在于本机私有文件。 */
export interface WeixinCredentials {
    readonly botId: string;
    readonly baseURL: string;
    readonly botToken: string;
    /** 扫码的微信用户在 iLink 中的标识，可作为 Bot 主人 ID 的默认值。 */
    readonly ownerUserId?: string;
    readonly savedAt: number;
}
/** 账号隔离的私有存储：凭据按 botId 摘要命名，游标与凭据分文件保存。 */
export declare class WeixinLocalStore {
    readonly rootDir: string;
    constructor(rootDir: string);
    private file;
    saveCredentials(credentials: WeixinCredentials): void;
    loadCredentials(botId: string): WeixinCredentials | undefined;
    loadDefaultCredentials(): WeixinCredentials | undefined;
    loadCursor(botId: string): string;
    saveCursor(botId: string, cursor: string): void;
}
/** 与 runtime/config.ts 相同的数据目录规则，微信私有文件放在其 weixin 子目录。 */
export declare function defaultWeixinStoreDir(env?: NodeJS.ProcessEnv): string;
/** 令牌查找顺序：本地凭据（按 tokenRef、再按 botId），最后是以 tokenRef 命名的环境变量。 */
export declare function resolveWeixinToken(config: Pick<WeixinConfig, 'botId' | 'tokenRef'>, store?: Pick<WeixinLocalStore, 'loadCredentials'>, env?: NodeJS.ProcessEnv): string;
