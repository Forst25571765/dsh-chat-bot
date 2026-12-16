import type { ChatMessage } from '../contracts.js'
import { BotError } from '../errors.js'
import type { BotRepository, OwnerPermissionMode, OwnerPermissionState, TaskRecord } from '../ports/repositories.js'
import { sessionWorkspaceId } from '../ports/backend.js'
import type { ServiceDependencies } from './context.js'

export function isOwnerPermissionMode(value: string): value is OwnerPermissionMode {
  return value === 'strict' || value === 'bypass'
}

export function ownerPermissionScopes(
  botId: string,
  message: Pick<ChatMessage, 'platform' | 'botId' | 'senderId'>,
  workspaceId: string,
): { readonly global: string; readonly workspace: string } {
  return {
    global: JSON.stringify([botId, 'global', message.platform, message.botId, message.senderId]),
    workspace: JSON.stringify([botId, 'workspace', message.platform, message.botId, message.senderId, workspaceId]),
  }
}

export function resolveOwnerPermission(
  store: Pick<BotRepository, 'getOwnerPermission'>,
  botId: string,
  message: Pick<ChatMessage, 'platform' | 'botId' | 'senderId'>,
  workspaceId: string,
): OwnerPermissionState {
  const scopes = ownerPermissionScopes(botId, message, workspaceId)
  const global = store.getOwnerPermission?.(scopes.global)
  const workspace = store.getOwnerPermission?.(scopes.workspace)
  return { global, workspace, effective: workspace ?? global ?? 'strict' }
}

export function taskWorkspaceId(task: Pick<TaskRecord, 'session' | 'fileScope'>): string {
  return task.fileScope?.workspaceId ?? sessionWorkspaceId(task.session)
}

/** 管理主人原生会话的工具确认策略：支持全局默认与按工作区临时覆盖。 */
export class PermissionsService {
  constructor(private readonly options: ServiceDependencies) {}

  private activeWorkspace(message: ChatMessage): { readonly id: string; readonly title: string } {
    const { router, gateway } = this.options
    const native = router.selectedNative(message)
    const id = native?.native?.workspaceId ?? router.currentWorkspace(message)
    return { id, title: gateway.workspaceTitle?.(id) ?? id }
  }

  modeForTask(task: Pick<TaskRecord, 'message' | 'session' | 'fileScope'>): OwnerPermissionMode {
    return resolveOwnerPermission(this.options.store, this.options.auth.botId, task.message, taskWorkspaceId(task)).effective
  }

  status(message: ChatMessage): OwnerPermissionState & { readonly workspaceId: string; readonly workspaceTitle: string } {
    this.options.auth.require(message, 'owner.permissions')
    const workspace = this.activeWorkspace(message)
    const resolved = resolveOwnerPermission(this.options.store, this.options.auth.botId, message, workspace.id)
    return { ...resolved, workspaceId: workspace.id, workspaceTitle: workspace.title }
  }

  command(message: ChatMessage, args: string): string {
    const { auth, store, commandLink } = this.options
    auth.require(message, 'owner.permissions')
    if (!store.getOwnerPermission || !store.setOwnerPermission) {
      throw new BotError('PERMISSIONS_UNAVAILABLE', '当前存储未启用权限策略持久化。')
    }
    const workspace = this.activeWorkspace(message)
    const scopes = ownerPermissionScopes(auth.botId, message, workspace.id)
    const tokens = args.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (!tokens.length || (tokens.length === 1 && tokens[0] === 'status')) {
      const state = resolveOwnerPermission(store, auth.botId, message, workspace.id)
      return [
        `权限模式：${state.effective}（${state.workspace ? '工作区覆盖' : '继承全局'}）`,
        `工作区「${workspace.title}」：${state.workspace ?? '未覆盖'} · 全局：${state.global ?? 'strict'}`,
        `用法：${commandLink('owner.permissions', 'strict|bypass|reset')} · ${commandLink('owner.permissions', 'global <模式>')}`,
      ].join('\n')
    }
    if (tokens.length === 1 && tokens[0] === 'reset') {
      store.setOwnerPermission(scopes.workspace, undefined)
      const fallback = store.getOwnerPermission(scopes.global) ?? 'strict'
      return `已清除工作区「${workspace.title}」覆盖，恢复全局默认：${fallback}。`
    }
    if (tokens.length === 1 && isOwnerPermissionMode(tokens[0]!)) {
      const mode = tokens[0]!
      store.setOwnerPermission(scopes.workspace, mode)
      const global = store.getOwnerPermission(scopes.global) ?? 'strict'
      return `工作区「${workspace.title}」已设为 ${mode}（全局：${global}）。`
    }
    if (tokens.length === 2 && tokens[0] === 'global' && isOwnerPermissionMode(tokens[1]!)) {
      const mode = tokens[1]!
      store.setOwnerPermission(scopes.global, mode)
      const override = store.getOwnerPermission(scopes.workspace)
      return override
        ? `全局默认已设为 ${mode}（当前工作区仍覆盖为 ${override}，可用 ${commandLink('owner.permissions', 'reset')} 清除）。`
        : `全局默认已设为 ${mode}。`
    }
    throw new BotError('USAGE', '请指定 strict、bypass、reset 或 global <strict|bypass>。')
  }
}
