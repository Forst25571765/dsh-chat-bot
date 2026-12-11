import { realpath } from 'node:fs/promises'
import { BotError } from '../core/errors.js'
import type { ChatMessage } from '../core/contracts.js'
import type { HostAccess } from './access.js'
import { object, type HostWorkspaceRegistry } from './dsh-host-gateway.js'
import type { HostAgent, HostControlContext, HostInteractions } from './interactions.js'
import type { TextToolRegistry } from './tool-registry.js'
import { isPublicWorkspacePath, resolveWorkspacePath } from './workspace-files.js'
import { startingPath } from './workspace-ignore.js'

export const workspaceEditTool = 'edit_workspace_file'
const fileLimit = 1024 * 1024
type Target = { targetKey: string }
interface HostFileSystem {
  readonly sandboxMode?: string
  processPathFromHostPath(path: string): string | undefined
  processPath(target: Target): string
  resolve(path: string, options: { signal: AbortSignal }): Promise<Target>
  contains(parent: Target, child: Target): boolean
  stat(target: Target, signal: AbortSignal): Promise<{ type: string; version: string } | undefined>
  readBytes(target: Target, signal: AbortSignal, maxBytes: number): Promise<Uint8Array>
  writeText(target: Target, content: string, intent: { kind: 'replaceIfVersion'; version: string },
    signal: AbortSignal, sandboxPolicy?: unknown): Promise<{ version: string }>
}

export function workspaceEditFileSystem(host: HostControlContext): HostFileSystem | undefined {
  const fs = host.get?.('fs') as HostFileSystem | undefined
  if (fs && typeof fs.processPathFromHostPath === 'function' && typeof fs.processPath === 'function' && typeof fs.resolve === 'function' && typeof fs.contains === 'function'
    && typeof fs.stat === 'function' && typeof fs.readBytes === 'function' && typeof fs.writeText === 'function') return fs
}

function proposal(source: string, oldText: string, newText: string) {
  const bom = source.startsWith('\uFEFF') ? '\uFEFF' : ''
  const raw = source.slice(bom.length)
  // 按原始字节的文本位置替换，仅对匹配串兼容 LF/CRLF，保留其余文件内容。
  const escaped = oldText.split('\n').map(line => line.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('\\r?\\n')
  const pattern = new RegExp(escaped, 'gu')
  const match = pattern.exec(raw)
  // 第二次搜索从首个匹配的下一个字符起，检查相互重叠的匹配。
  if (match && oldText) pattern.lastIndex = match.index + String.fromCodePoint(raw.codePointAt(match.index)!).length
  if (!match || (!oldText && raw) || (oldText && pattern.test(raw))) {
    throw new BotError('WORKSPACE_EDIT_MATCH', '请先读取当前文件，提供唯一匹配的原文。空原文仅用于已有的空文件。')
  }
  const offset = match.index
  const rest = raw.slice(offset + match[0].length)
  const prefix = raw.slice(0, offset)
  const ending = match[0].match(/\r?\n/u)?.[0] ?? rest.match(/\r?\n/u)?.[0] ?? raw.match(/\r?\n/u)?.[0] ?? '\n'
  const replacement = newText.replaceAll('\n', ending)
  const after = bom + prefix + replacement + rest
  if (source === after) throw new BotError('WORKSPACE_EDIT_NO_CHANGE', '替换前后没有变化。')
  if (Buffer.byteLength(after) > fileLimit) throw new BotError('WORKSPACE_EDIT_SIZE', '修改后文件超过了 1 MiB。')
  const beforeLine = prefix.slice(prefix.lastIndexOf('\n') + 1)
  const afterLine = rest.split(/\r?\n/u, 1)[0]!
  const lines = (value: string, sign: string) => (beforeLine + value + afterLine).split(/\r?\n/u).map(line => sign + line).join('\n')
  const diff = lines(match[0], '- ') + '\n' + lines(replacement, '+ ')
  return { after, diff, line: prefix.split('\n').length }
}

async function editTarget(fs: HostFileSystem, registeredPath: string, path: string, signal: AbortSignal) {
  const root = await realpath(registeredPath)
  const absolute = await resolveWorkspacePath(root, path)
  const rules = await startingPath(root, path, signal)
  if (rules.parents.ignores(path)) throw new BotError('WORKSPACE_PATH', '文件已被工作区忽略。')
  const base = fs.processPathFromHostPath(root)
  const mapped = fs.processPathFromHostPath(absolute)
  if (!base || !mapped) throw new BotError('WORKSPACE_PATH', 'DSH 文件系统无法访问选定的工作区。')
  const directory = await fs.resolve(base, { signal })
  const target = await fs.resolve(mapped, { signal })
  if (!fs.contains(directory, target) || fs.processPath(target) !== mapped) throw new BotError('WORKSPACE_PATH', '文件路径已改变或不在选定的工作区内。')
  return target
}

export function registerWorkspaceEditor(tools: TextToolRegistry, fs: HostFileSystem, host: HostControlContext,
  access: HostAccess, workspaces: HostWorkspaceRegistry, interactions: HostInteractions, selected: (message: ChatMessage) => string) {
  return tools.register({
    name: workspaceEditTool,
    description: '按用户要求修改当前工作区中一个已有文本文件。先读文件，传入唯一原文和替换文本。工具会直接向 QQ 发送实际差异并等待本人确认，返回结果后再报告。每条用户请求只发起一次修改。',
    parameters: { type: 'object', properties: { path: { type: 'string', description: '工作区相对路径' },
      oldText: { type: 'string', description: '唯一匹配的原文，已有空文件传空串' }, newText: { type: 'string', description: '完整替换文本' } },
      required: ['path', 'oldText', 'newText'], additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute(args, exec) {
      const { agent, signal } = exec
      const task = access.workspaceEditTask(agent)
      const id = task.session.route.workspaceId
      const workspace = workspaces.get(id)
      const { path, oldText, newText } = object(args)
      if (!agent || !workspace?.path || typeof path !== 'string' || !isPublicWorkspacePath(path)) {
        throw new BotError('WORKSPACE_PATH', '请使用所选工作区内已有公开文本文件的相对路径。')
      }
      if (typeof oldText !== 'string' || typeof newText !== 'string' || oldText.length + newText.length > 2000) {
        throw new BotError('WORKSPACE_EDIT_PREVIEW', '请缩小本次修改，以便在 QQ 中显示完整的原文和替换文本。')
      }
      const assertCurrent = () => {
        signal.throwIfAborted()
        if (access.workspaceEditTask(agent).requestId !== task.requestId || selected(task.message) !== id || workspaces.get(id)?.path !== workspace.path) {
          throw new BotError('WORKSPACE_SCOPE', '工作区或任务已经改变，请在当前工作区重新提出修改。')
        }
      }
      try {
        assertCurrent()
        const target = await editTarget(fs, workspace.path, path, signal)
        const info = await fs.stat(target, signal)
        if (info?.type !== 'file' || !info.version) throw new BotError('WORKSPACE_FILE', '请指定已有的普通文本文件。')
        const bytes = await fs.readBytes(target, signal, fileLimit)
        if (bytes.includes(0)) throw new BotError('WORKSPACE_FILE', '只能修改 UTF-8 文本文件。')
        const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
        const change = proposal(source, oldText.replaceAll('\r\n', '\n'), newText.replaceAll('\r\n', '\n'))
        const stale = () => new BotError('WORKSPACE_EDIT_STALE', '文件在预览后发生变化，请重新读取并发起修改。')
        if ((await fs.stat(target, signal))?.version !== info.version) throw stale()
        host.emit?.('fs/observed', target, { kind: 'present', version: info.version }, exec)
        assertCurrent()
        const prompt = '工作区 ' + (workspace.title || id) + '\n' + path + ' 第 ' + change.line + ' 行\n' + change.diff
        if (/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(prompt)) {
          throw new BotError('WORKSPACE_EDIT_PREVIEW', '路径或文字包含无法在 QQ 预览中可靠显示的控制字符。')
        }
        if (!await interactions.confirmWorkspaceEdit(agent, prompt, signal)) return '已取消修改 ' + path + '。'
        assertCurrent()
        const fresh = await editTarget(fs, workspace.path, path, signal)
        if (fresh.targetKey !== target.targetKey) throw stale()
        const intent = await host.waterfall?.('fs/write-intent', fresh, exec, () => undefined)
        if (intent !== undefined && (object(intent).kind !== 'replaceIfVersion' || object(intent).version !== info.version)) throw stale()
        const resolver = host.get?.('sandboxPolicy') as { resolve(args: { session: HostAgent['session'] }): unknown } | undefined
        const policy = resolver?.resolve({ session: agent.session })
        if (fs.sandboxMode !== undefined && !policy) throw new BotError('WORKSPACE_EDIT_POLICY', 'DSH 无法核对本次会话的文件写入权限。')
        assertCurrent()
        const result = await fs.writeText(fresh, change.after, { kind: 'replaceIfVersion', version: info.version }, signal, policy)
        host.emit?.('fs/observed', fresh, { kind: 'present', version: result.version }, exec)
        return '已写入 ' + path + ' 第 ' + change.line + ' 行。'
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof BotError) throw error
        if (object(error).code === 'FS_STALE_VERSION') throw new BotError('WORKSPACE_EDIT_STALE', '文件在预览后发生变化，修改已停止。')
        if (object(error).code === 'FS_SANDBOX_DENIED') throw new BotError('WORKSPACE_EDIT_POLICY', 'DSH 当前会话的沙箱限制了这次写入。')
        throw new BotError('WORKSPACE_EDIT_FILE', 'DSH 无法完成此次文件操作，请核对路径、UTF-8 编码、1 MiB 大小限制及工作区权限。')
      }
    },
  }, { when: ({ agent }) => access.isWorkspaceEditSession(agent) })
}
