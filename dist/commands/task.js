import { BotError } from '../core/errors.js';
export function registerTaskCommands(registry) {
    for (const [name, description] of [['status', '查询'], ['stop', '停止'], ['result', '取回结果']]) {
        registry.register({ id: 'task.' + name, name, usage: '[任务ID]', description,
            permissions: [name === 'stop' ? 'task.stop' : 'task.read'], execution: 'control', async execute(context) {
                if (/\s/.test(context.args))
                    throw new BotError('USAGE', '任务命令仅接受一个可选的任务 ID。');
                const task = name === 'stop'
                    ? context.services.tasks.lookupForStop(context.message, context.args || undefined, context.pinnedTaskId)
                    : context.services.tasks.lookup(context.message, context.args || undefined, context.pinnedTaskId);
                context.pinTask(task.requestId);
                if (name === 'stop')
                    return context.services.tasks.stop(context.message, task, context.signal, context.context?.replyAddress);
                return context.services.tasks[name](context.message, task, context.signal);
            } });
    }
}
