import { BotError } from '../core/errors.js'
import type { CommandRegistry } from '../core/commands/registry.js'
import type { CommandContext } from '../core/commands/types.js'

export function registerTaskCommands(registry: CommandRegistry<CommandContext>): void {
  for (const [name, description] of [['status', '查询任务状态'], ['stop', '停止任务'], ['result', '取回任务结果']] as const) {
    registry.register({ id: 'task.' + name, name, section: '任务管理', access: 'user', usage: '[任务ID]', description,
      permissions: [name === 'stop' ? 'task.stop' : 'task.read'], execution: 'control', async execute(context) {
        if (/\s/.test(context.args)) throw new BotError('USAGE', '任务命令仅接受一个可选的任务 ID。')
        const task = name === 'stop'
          ? context.services.tasks.lookupForStop(context.message, context.args || undefined, context.pinnedTaskId)
          : context.services.tasks.lookup(context.message, context.args || undefined, context.pinnedTaskId)
        context.pinTask(task.requestId)
        if (name === 'stop') return context.services.tasks.stop(context.message, task, context.signal, context.context?.replyAddress)
        return context.services.tasks[name](context.message, task, context.signal)
      } })
  }
}
