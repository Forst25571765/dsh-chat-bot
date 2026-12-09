import { sessionWorkspaceId } from '../ports/backend.js';
export function taskRef(task) {
    return { workspaceId: sessionWorkspaceId(task.session), sessionId: task.session.sessionId, runId: task.requestId };
}
export function taskLabel(task) { return task.requestId.slice(-12); }
