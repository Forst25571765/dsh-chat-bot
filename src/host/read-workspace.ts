import { realpath } from 'node:fs/promises'
import { BotError } from '../core/errors.js'
import type { HostAccess } from './access.js'
import { object, type HostWorkspaceRegistry } from './dsh-host-gateway.js'
import type { TextToolRegistry } from './tool-registry.js'
import { isPublicWorkspacePath, readWorkspaceText } from './workspace-files.js'
import { startingPath } from './workspace-ignore.js'
import { listWorkspaceFiles, searchWorkspaceFiles } from './workspace-search.js'

export const workspaceReadTool = 'read_workspace_file'
const pageLines = 80

async function readWorkspaceFile(root: string, { path, offset = 0 }: Record<string, unknown>, signal: AbortSignal) {
  if (typeof path !== 'string' || !isPublicWorkspacePath(path)) throw new BotError('WORKSPACE_FILE', '请提供工作区内公开项目文件的相对路径。')
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw new BotError('WORKSPACE_FILE', '行偏移必须是非负整数。')
  let lines: string[]
  try {
    const rules = await startingPath(root, path, signal)
    if (rules.parents.ignores(path)) throw new BotError('WORKSPACE_PATH', '文件已被工作区忽略。')
    lines = (await readWorkspaceText(root, path, signal)).split(/\r?\n/)
  }
  catch {
    signal.throwIfAborted()
    throw new BotError('WORKSPACE_FILE', '该路径无法作为当前工作区的文本文件读取。')
  }
  const text = lines.slice(offset, offset + pageLines).map(line => line.length > 500 ? line.slice(0, 500) + '…' : line).join('\n')
  return path + '\n' + text + (offset + pageLines < lines.length ? '\n可继续读取 offset=' + (offset + pageLines) : '')
}

interface WorkspaceTool {
  readonly name: string
  readonly description: string
  readonly properties: Record<string, unknown>
  readonly required: string[]
  run(root: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string>
}

const pathProperty = { type: 'string', description: '工作区相对路径。列目录和搜索时省略表示根目录。' }
const offsetProperty = { type: 'integer', minimum: 0 }
const reader: WorkspaceTool = {
  name: workspaceReadTool, description: '读取当前工作区内的项目文本。offset 从 0 开始，第 N 行的偏移为 N-1。',
  properties: { path: pathProperty, offset: offsetProperty }, required: ['path'], run: readWorkspaceFile,
}
const definitions: WorkspaceTool[] = [
  reader,
  { name: 'list_workspace_files', description: '列出当前工作区某个目录的直接子目录和文件，可按返回的 offset 翻页。',
    properties: { path: pathProperty, offset: offsetProperty }, required: [], run: listWorkspaceFiles },
  { name: 'search_workspace_files', description: '搜索当前工作区的目录或单个文件。content 按字面关键词返回相对路径、行号、命中行。path 按文件路径搜索。核对测试覆盖时也要按功能词、文件名和断言搜索，再读取相关测试上下文。回答时引用实际确认的路径和行号。',
    properties: { query: { type: 'string', minLength: 1, maxLength: 160 }, mode: { type: 'string', enum: ['content', 'path'] }, path: pathProperty },
    required: ['query'], run: searchWorkspaceFiles },
]
export const workspaceToolNames: readonly string[] = Object.freeze(definitions.map(tool => tool.name))

function registerTool(tools: TextToolRegistry, access: HostAccess, workspaces: HostWorkspaceRegistry, tool: WorkspaceTool) {
  return tools.register({
    name: tool.name, description: tool.description,
    parameters: { type: 'object', properties: tool.properties, required: tool.required, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute(args, { agent, signal }) {
      signal.throwIfAborted()
      const task = access.workspaceTask(agent)
      const id = task.session.route.workspaceId
      const path = workspaces.get(id)?.path
      if (!path) throw new BotError('WORKSPACE_FILE', '当前工作区没有可读取的项目目录。')
      let root: string
      try { root = await realpath(path) }
      catch { throw new BotError('WORKSPACE_FILE', '无法访问当前工作区的项目目录。') }
      const result = await tool.run(root, object(args), signal)
      signal.throwIfAborted()
      if (access.workspaceTask(agent).requestId !== task.requestId || workspaces.get(id)?.path !== path) {
        throw new BotError('WORKSPACE_SCOPE', '工作区任务已变化。')
      }
      return result
    },
  }, { when: ({ agent }) => access.isWorkspaceSession(agent) })
}

export function registerWorkspaceReader(tools: TextToolRegistry, access: HostAccess, workspaces: HostWorkspaceRegistry) {
  return registerTool(tools, access, workspaces, reader)
}

export function registerWorkspaceTools(tools: TextToolRegistry, access: HostAccess, workspaces: HostWorkspaceRegistry) {
  const disposers: Array<() => void> = []
  const dispose = () => { for (const remove of disposers.splice(0).reverse()) remove() }
  try {
    for (const tool of definitions) disposers.push(registerTool(tools, access, workspaces, tool))
  } catch (error) { dispose(); throw error }
  return dispose
}
