import { BotError } from '../core/errors.js'
import type { CommandRegistry } from '../core/commands/registry.js'
import type { CommandContext } from '../core/commands/types.js'

export function registerSessionCommands(registry: CommandRegistry<CommandContext>): void {
  registry.register({ id: 'workspace.select', name: 'ws', description: '管理 QQ 私聊工作区，查看历史摘要',
    usage: '[list [页码] | use 工作区名或ID | rename 新名称 | summary | history]',
    permissions: ['workspace.select'], execution: 'serial',
    execute({ args, message, signal, services: { sessions } }) {
      if (args === 'summary' || args === 'history') return sessions.workspaceSummary(message, signal)
      const rename = /^rename(?:\s+([\s\S]+))?$/u.exec(args)
      if (rename) return sessions.renameWorkspace(message, rename[1]?.trim() ?? '', signal)
      return sessions.workspace(message, args)
    } })
  registry.register({ id: 'session.new', name: 'new', description: '新会话', access: 'user', permissions: ['session.reset'], execution: 'idle', execute(context) {
    if (context.args) throw new BotError('USAGE', '新会话命令不接受参数。')
    return context.services.sessions.startNew(context.message, context.requestId, context.signal, context.context)
  } })
}
