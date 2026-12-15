import { BotError } from '../core/errors.js'
import type { CommandRegistry } from '../core/commands/registry.js'
import type { CommandContext } from '../core/commands/types.js'

export function registerInteractionCommands(registry: CommandRegistry<CommandContext>): void {
  registry.register({ id: 'interaction.input', name: 'input', section: '任务交互', usage: '交互ID 回答内容', description: '回答任务提问',
    permissions: ['interaction.answer'], execution: 'control', async execute(context) {
      const answer = context.args.match(/^(\S+)\s+([\s\S]+)$/)
      if (!answer) throw new BotError('USAGE', '请提供交互 ID 和回答内容。')
      const { task } = context.services.interactions.target(context.message, answer[1]!)
      context.pinTask(task.requestId)
      return context.services.interactions.answer(context.message, context.requestId, answer[1]!,
        { kind: 'input', text: answer[2]! }, context.signal, context.context?.replyAddress, context.pinnedTaskId)
    } })
}
