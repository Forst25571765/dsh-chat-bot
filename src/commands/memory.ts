import { BotError } from '../core/errors.js'
import type { CommandRegistry } from '../core/commands/registry.js'
import type { CommandContext } from '../core/commands/types.js'
import type { MemoryTarget } from '../core/services/memory.js'

export function registerMemoryCommands(registry: CommandRegistry<CommandContext>): void {
  registry.register({ id: 'memory.list', name: 'memory', section: '长期记忆', description: '列出当前聊天可见的记忆', permissions: ['memory.read'], execution: 'control', execute(context) {
    if (context.args && context.args !== 'list') throw new BotError('USAGE', '记忆列表命令只接受可选参数 list。')
    const items = context.services.memory.list(context.message)
    return items.length ? items.map(item => `${item.id}：${item.text}`).join('\n') : '当前没有可见的长期记忆。'
  } })
  registry.register({ id: 'memory.remember', name: 'remember', section: '长期记忆', usage: '[me|here|shared:空间ID] 内容', description: '保存长期记忆',
    permissions: ['memory.write'], execution: 'serial', execute(context) {
      const match = context.args.match(/^(me|here|shared:\S+)\s+([\s\S]+)$/)
      const target: MemoryTarget | undefined = !match ? undefined : match[1] === 'me' ? 'personal' : match[1] === 'here' ? 'chat' : match[1] as MemoryTarget
      const item = context.services.memory.remember(context.message, context.requestId, match ? match[2]! : context.args, target)
      return `已保存长期记忆 ${item.id}。开启新会话后仍可使用。`
    } })
  registry.register({ id: 'memory.forget', name: 'forget', section: '长期记忆', usage: '记忆ID', description: '删除有权管理的记忆',
    permissions: ['memory.delete'], execution: 'serial', execute(context) {
      if (!context.args || /\s/.test(context.args)) throw new BotError('USAGE', '请提供一个记忆 ID。')
      context.services.memory.forget(context.message, context.args)
      return '已删除记忆，后续不再检索；已有会话中的历史引用保留。'
    } })
}
