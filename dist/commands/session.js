import { BotError } from '../core/errors.js';
export function registerSessionCommands(registry) {
    registry.register({ id: 'session.new', name: 'new', description: '新会话', access: 'user', permissions: ['session.reset'], execution: 'idle', execute(context) {
            if (context.args)
                throw new BotError('USAGE', '新会话命令不接受参数。');
            return context.services.sessions.startNew(context.message, context.requestId, context.signal, context.context);
        } });
}
