import ignore from 'ignore'
import { BotError } from '../core/errors.js'
import { readWorkspaceIgnore, resolveWorkspacePath } from './workspace-files.js'

export type WorkspacePath = { path: string; parents: ignore.Ignore }

export async function directoryRules(target: string, { path, parents }: WorkspacePath, signal: AbortSignal, charge?: (bytes: number) => void) {
  const patterns = await readWorkspaceIgnore(target, signal)
  if (!patterns) return parents
  charge?.(Buffer.byteLength(patterns))
  const rules = ignore({ ignorecase: false }).add(parents)
  if (!path) return rules.add(patterns)
  const base = '/' + path.replace(/[[\]*?]/gu, '\\$&') + '/'
  // 将子目录规则锚定在工作区路径上。合并后，子目录可以恢复父规则排除的项目。
  for (const line of patterns.split(/\r?\n/u)) {
    if (!line.trim() || line.startsWith('#')) continue
    const negative = line.startsWith('!')
    const pattern = negative ? line.slice(1) : line
    if (!pattern || pattern === '/') continue
    const anchored = pattern.replace(/\/$/u, '').includes('/')
    rules.add((negative ? '!' : '') + base + (anchored ? '' : '**/') + pattern.replace(/^\//u, ''))
  }
  return rules
}

export async function startingPath(root: string, path: string, signal: AbortSignal): Promise<WorkspacePath> {
  let current: WorkspacePath = { path: '', parents: ignore({ ignorecase: false }) }
  for (const part of path ? path.split('/') : []) {
    signal.throwIfAborted()
    if (current.path && current.parents.ignores(current.path + '/')) throw new BotError('WORKSPACE_PATH', '该路径已被工作区的忽略规则排除。')
    const parents = await directoryRules(await resolveWorkspacePath(root, current.path), current, signal)
    const next = current.path ? current.path + '/' + part : part
    current = { path: next, parents }
  }
  return current
}
