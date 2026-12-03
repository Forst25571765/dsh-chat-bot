export function taskRef(task) {
    return { workspaceId: task.session.route.workspaceId, sessionId: task.session.sessionId, runId: task.requestId };
}
export function taskLabel(task) { return task.requestId.slice(-12); }
