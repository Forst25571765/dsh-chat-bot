import { BotError } from '../errors.js'
import type { ReplyContent } from '../contracts.js'

export type CommandAccess = 'user' | 'admin'

export interface CommandReply extends ReplyContent {
  readonly ownerWorkspace?: string
  readonly historyScope?: 'all' | 'own_bot'
}

export interface CommandHelp {
  readonly description: string
  readonly usage?: string
  readonly section?: string
}

export interface CommandDefinition<Context = unknown> extends CommandHelp {
  readonly id: string
  readonly name: string
  readonly aliases?: readonly string[]
  /** user 允许已通过渠道准入的普通用户；缺省仅管理员。 */
  readonly access?: CommandAccess
  readonly permissions?: readonly string[]
  readonly execution: 'serial' | 'control' | 'idle'
  execute(context: Context): string | CommandReply | Promise<string | CommandReply>
}

export type CommandPolicy = Pick<CommandDefinition, 'id' | 'access' | 'permissions'>

export type ParsedCommand<Context> =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'command'; readonly name: string; readonly args: string; readonly command?: CommandDefinition<Context> }

/** 解析、帮助和调度使用同一份注册信息。启动后冻结以保持队列语义稳定。 */
export class CommandRegistry<Context = unknown> {
  private readonly definitions = new Map<string, CommandDefinition<Context>>()
  private readonly names = new Map<string, string>()
  private sealed = false
  readonly prefixes: readonly string[]

  constructor(prefixes: readonly string[] = ['/', '\\']) {
    if (!prefixes.length || prefixes.some(value => !value || value.length > 4 || /\s/.test(value))) {
      throw new BotError('COMMAND_PREFIX', '命令前缀须为 1 到 4 个非空白字符。')
    }
    this.prefixes = [...new Set(prefixes)].sort((left, right) => right.length - left.length)
  }

  register(definition: CommandDefinition<Context>): () => void {
    if (this.sealed) throw new BotError('COMMANDS_SEALED', '运行期间不能修改命令注册，请在启动前完成注册。')
    const names = [definition.name, ...(definition.aliases ?? [])].map(name => name.toLowerCase())
    if (!definition.id || typeof definition.execute !== 'function' || !['serial', 'control', 'idle'].includes(definition.execution)
      || (definition.access !== undefined && !['user', 'admin'].includes(definition.access))
      || this.definitions.has(definition.id) || new Set(names).size !== names.length
      || names.some(name => !/^[\p{L}_][\p{L}\p{N}_-]*$/u.test(name) || this.names.has(name))) {
      throw new BotError('COMMAND_CONFLICT', '命令名称、别名或标识已注册，或名称格式不合法。')
    }
    const saved = Object.freeze({ ...definition, access: definition.access ?? 'admin', aliases: definition.aliases ? Object.freeze([...definition.aliases]) : undefined,
      permissions: Object.freeze([...(definition.permissions ?? [])]) })
    this.definitions.set(saved.id, saved)
    for (const name of names) this.names.set(name, saved.id)
    return () => {
      if (this.sealed) throw new BotError('COMMANDS_SEALED', '请停止实例后再移除命令。')
      this.definitions.delete(saved.id)
      for (const name of names) this.names.delete(name)
    }
  }

  seal(): void { this.sealed = true }
  get(id: string): CommandDefinition<Context> | undefined { return this.definitions.get(id) }
  list(): readonly CommandDefinition<Context>[] { return [...this.definitions.values()] }

  parse(input: string): ParsedCommand<Context> {
    const text = input.trimStart()
    const prefix = this.prefixes.find(value => text.startsWith(value))
    if (!prefix) return { kind: 'text', text: input }
    if (text.startsWith(prefix + prefix)) return { kind: 'text', text: text.slice(prefix.length) }
    const match = text.slice(prefix.length).match(/^([\p{L}_][\p{L}\p{N}_-]*)(?:\s+([\s\S]*))?$/u)
    if (!match) return { kind: 'text', text: input }
    const name = match[1]!.toLowerCase()
    return { kind: 'command', name, args: match[2]?.trim() ?? '', command: this.definitions.get(this.names.get(name) ?? '') }
  }

  render(id: string, args = ''): string {
    const command = this.get(id)
    return command ? `${this.prefixes[0]}${command.name}${args ? ' ' + args : ''}` : '请到宿主界面处理'
  }

  help(allowed: (permissions: readonly string[], command: CommandDefinition<Context>) => boolean = () => true,
    describe: (command: CommandDefinition<Context>) => CommandHelp | undefined = command => command): string {
    const sections = new Map<string, string[]>()
    for (const command of this.list()) {
      if (!allowed(command.permissions ?? [], command)) continue
      const info = describe(command)
      if (!info) continue
      const section = info.section ?? '扩展命令'
      const lines = sections.get(section) ?? []
      const aliases = command.aliases?.map(alias => this.prefixes[0] + alias).join('、')
      lines.push(this.render(command.id, info.usage) + '  ' + info.description + (aliases ? '（别名 ' + aliases + '）' : ''))
      sections.set(section, lines)
    }
    return [...sections].map(([name, lines]) => '【' + name + '】\n' + lines.join('\n')).join('\n\n')
  }
}
