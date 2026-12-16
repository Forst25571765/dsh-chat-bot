import type { ChatMessage, MessageContext } from '../contracts.js'
import type { SessionService } from '../services/session.js'
import type { HistoryService } from '../services/history.js'
import type { TaskService } from '../services/task.js'
import type { InteractionService } from '../services/interaction.js'
import type { MemoryService } from '../services/memory.js'
import type { FileService } from '../services/files.js'
import type { OwnerFileService } from '../services/owner-files.js'
import type { PermissionsService } from '../services/permissions.js'

type ServiceAPI<T> = { [Key in keyof T]: T[Key] }

export interface CommandContext {
  readonly message: ChatMessage
  readonly signal: AbortSignal
  readonly context?: MessageContext
  readonly requestId: string
  readonly args: string
  readonly pinnedTaskId?: string
  readonly services: {
    readonly sessions: ServiceAPI<SessionService>
    readonly history: ServiceAPI<HistoryService>
    readonly tasks: ServiceAPI<TaskService>
    readonly interactions: ServiceAPI<InteractionService>
    readonly memory: ServiceAPI<MemoryService>
    readonly files: ServiceAPI<FileService>
    readonly ownerFiles: ServiceAPI<OwnerFileService>
    readonly permissions: ServiceAPI<PermissionsService>
  }
  pinTask(id: string): void
  help(): string
}
