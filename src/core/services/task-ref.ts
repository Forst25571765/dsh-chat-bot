import type { TaskRecord } from '../ports/repositories.js'
import { sessionWorkspaceId, type TaskRef } from '../ports/backend.js'

export function taskRef(task: TaskRecord): TaskRef {
  return { workspaceId: sessionWorkspaceId(task.session), sessionId: task.session.sessionId, runId: task.requestId }
}

export function taskLabel(task: TaskRecord): string { return task.requestId.slice(-12) }
