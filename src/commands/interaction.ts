import { BotError } from '../core/errors.js'
import type { CommandRegistry } from '../core/commands/registry.js'
import type { CommandContext } from '../core/commands/types.js'

export function registerInteractionCommands(registry: CommandRegistry<CommandContext>): void {
  for (const [name, description] of [['approve', '同意'], ['deny', '拒绝'], ['input', '回答']] as const) {
    registry.register({ id: 'interaction.' + name, name, usage: name === 'input' ? '交互ID 回答内容' : '交互ID', description,
      permissions: ['interaction.answer'], execution: 'control', async execute(context) {
        const answer = context.args.match(/^(\S+)(?:\s+([\s\S]+))?$/)
        if (!answer || (name === 'input' && !answer[2]) || (name !== 'input' && answer[2])) {
          throw new BotError('USAGE', name === 'input' ? '请提供交互 ID 和回答内容。' : '请提供一个交互 ID。')
        }
        const { task } = context.services.interactions.target(context.message, answer[1]!)
        context.pinTask(task.requestId)
        return context.services.interactions.answer(context.message, context.requestId, answer[1]!, name === 'input'
          ? { kind: 'input', text: answer[2]! } : { kind: 'approval', approved: name === 'approve' },
        context.signal, context.context?.replyAddress, context.pinnedTaskId)
      } })
  }
}
