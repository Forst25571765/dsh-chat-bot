import { errorLabel } from './core/ports/logging.js';
import { BotError } from './core/errors.js';
import { IlinkApi } from './channels/weixin/ilink.js';
import { loginWeixin } from './channels/weixin/login.js';
import { defaultWeixinStoreDir, WeixinLocalStore } from './channels/weixin/store.js';
const controller = new AbortController();
const stop = () => controller.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
    const directory = defaultWeixinStoreDir(process.env);
    const api = new IlinkApi({ baseURL: process.env.WEIXIN_BOT_BASE_URL, debugProtocol: process.env.WEIXIN_DEBUG_PROTOCOL === '1', log: console });
    const credentials = await loginWeixin({ api, store: new WeixinLocalStore(directory), signal: controller.signal, log: console });
    console.log('微信账号已绑定。');
    console.log('账号 ID（WEIXIN_BOT_ID）：' + credentials.botId);
    console.log('接口地址（WEIXIN_BOT_BASE_URL）：' + credentials.baseURL);
    if (credentials.ownerUserId)
        console.log('扫码用户 ID（可作 WEIXIN_OWNER_USER_ID）：' + credentials.ownerUserId);
    console.log('凭据已保存到私有目录：' + directory);
}
catch (error) {
    if (!controller.signal.aborted) {
        console.error('微信扫码登录失败：' + (error instanceof BotError ? error.message : errorLabel(error)));
        process.exitCode = 1;
    }
}
finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
}
