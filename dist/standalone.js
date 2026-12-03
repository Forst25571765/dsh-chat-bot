import { errorLabel } from './core/ports/logging.js';
import { readQqConfig, startQq } from './host/runtime.js';
const controller = new AbortController();
const stop = () => controller.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
    const config = readQqConfig(process.env);
    if (!config)
        throw new Error('请设置 QQ_BOT_APP_ID 和 QQ_BOT_APP_SECRET。');
    await startQq(config, controller.signal, console, undefined, { logIdentities: process.env.QQ_LOG_IDENTITIES === '1' });
}
catch (error) {
    if (!controller.signal.aborted) {
        const detail = error instanceof Error && error.message.startsWith('请') ? error.message : errorLabel(error);
        console.error('QQ 机器人启动失败：' + detail);
        process.exitCode = 1;
    }
}
finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
}
