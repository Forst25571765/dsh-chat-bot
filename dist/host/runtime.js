import { runBot } from '../core/bot.js';
import { createQqClient, QqAdapter } from '../channels/qq/index.js';
import { echo } from '../handlers/echo.js';
import { startDshBot } from '../runtime/create-bot.js';
export { readQqConfig } from '../channels/qq/config.js';
export { startDshBot, createBot } from '../runtime/create-bot.js';
export async function startQq(config, signal, log, handler = echo, options = {}) {
    if (signal.aborted)
        return;
    const client = await createQqClient(config);
    await runBot(new QqAdapter(config.appId, client, log, options.logIdentities), handler, signal, options);
}
/** 兼容旧 QQ 启动调用，核心和存储由统一运行时创建。 */
export async function startDshQq(qq, config, host, signal, log) {
    await startDshBot(config, [{ platform: 'qq', accountId: qq.appId, allowedUserIds: config.allowedUserIds,
            allowedGroupIds: config.allowedGroupIds, adminUserIds: config.adminUserIds, ownerUserId: config.ownerUserId,
            groupSessionMode: config.groupSessionMode, replyTtlMs: config.replyTtlMs }], host, signal, log, { env: { QQ_BOT_APP_SECRET: qq.appSecret } });
}
