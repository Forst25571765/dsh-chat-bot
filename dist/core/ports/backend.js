export function sessionWorkspaceId(session) {
    return session.native?.workspaceId ?? session.route.workspaceId;
}
