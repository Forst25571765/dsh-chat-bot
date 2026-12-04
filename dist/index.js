import { errorLabel } from './core/ports/logging.js';
import { readDeployment } from './runtime/config.js';
import { startDshBot } from './runtime/create-bot.js';
import { BotError } from './core/errors.js';
export const name = 'dsh-chat-bot';
export const inject = ['sessionController', 'workspaceRegistry', 'agents', 'tools'];
export function apply(ctx) {
    const deployment = readDeployment(process.env);
    if (!deployment) {
        ctx.logger.info('dsh-chat-bot 已加载；配置并启用至少一个渠道账号后重启。');
        return;
    }
    ctx.effect(() => {
        const controller = new AbortController();
        const weixin = ctx.get?.('weixinClientFactory');
        const factories = ctx.get?.('botChannelFactories');
        const commands = ctx.get?.('botCommands');
        const fileStore = ctx.get?.('botFileStore');
        const dshFiles = ctx.get?.('dshFileBridge');
        const running = startDshBot(deployment.config, deployment.channels, ctx, controller.signal, ctx.logger, {
            weixinClientFactory: typeof weixin === 'function' ? weixin : undefined,
            factories: factories && typeof factories === 'object' ? factories : undefined,
            commands: Array.isArray(commands) ? commands : undefined,
            fileStore: fileStore && typeof fileStore === 'object' ? fileStore : undefined,
            dshFiles: dshFiles && typeof dshFiles === 'object' ? dshFiles : undefined,
        }).catch(error => {
            if (!controller.signal.aborted)
                ctx.logger.error('机器人启动或连接失败：' + (error instanceof BotError ? error.message : errorLabel(error)));
        });
        return async () => { controller.abort(); await running; };
    });
}
