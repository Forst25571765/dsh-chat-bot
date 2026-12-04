import { BotError } from '../core/errors.js'
import type { CommandRegistry } from '../core/commands/registry.js'
import type { CommandContext } from '../core/commands/types.js'

export function registerSessionCommands(registry: CommandRegistry<CommandContext>): void {
  registry.register({ id: 'session.new', name: 'new', description: '新会话', access: 'user', permissions: ['session.reset'], execution: 'idle', execute(context) {
    if (context.args) throw new BotError('USAGE', '新会话命令不接受参数。')
    return context.services.sessions.startNew(context.message, context.requestId, context.signal, context.context)
  } })
}
