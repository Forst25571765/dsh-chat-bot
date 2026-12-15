import { BotError } from '../core/errors.js'
import type { CommandRegistry } from '../core/commands/registry.js'
import type { CommandContext } from '../core/commands/types.js'

export function registerSessionCommands(registry: CommandRegistry<CommandContext>): void {
  registry.register({ id: 'workspace.select', name: 'ws', section: '工作区管理', description: '查看或切换工作区',
    usage: '[list [页码] | use 工作区名或ID | rename 新名称 | summary | history]',
    permissions: ['workspace.select'], execution: 'serial',
    execute({ args, message, signal, services: { sessions } }) {
      if (args === 'summary' || args === 'history') return sessions.workspaceSummary(message, signal)
      const rename = /^rename(?:\s+([\s\S]+))?$/u.exec(args)
      if (rename) return sessions.renameWorkspace(message, rename[1]?.trim() ?? '', signal)
      return sessions.workspace(message, args)
    } })
  registry.register({ id: 'session.new', name: 'new', section: '会话管理', description: '开启新会话', access: 'user', permissions: ['session.reset'], execution: 'idle', execute(context) {
    if (context.args) throw new BotError('USAGE', '新会话命令不接受参数。')
    return context.services.sessions.startNew(context.message, context.requestId, context.signal, context.context)
  } })
  registry.register({ id: 'session.history', name: 'history', section: '会话管理', description: '查找会话、查看 ID 或读取原文',
    usage: '[日期 主题|current|read 编号或ID [关键词]]', access: 'user', permissions: ['history.read'], execution: 'control',
    execute: context => context.services.history.query(context.message, context.args, context.signal) })
  registry.register({ id: 'session.resume', name: 'resume', section: '会话管理', description: '按完整 ID 继续旧会话',
    usage: '<会话ID>', access: 'user', permissions: ['session.resume'], execution: 'serial',
    execute: context => context.services.history.resume(context.message, context.requestId, context.args, context.signal) })
}
