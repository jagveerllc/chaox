namespace Chaox.Domain.Workspaces;

/// <summary>
/// What each <see cref="WorkspaceRole"/> may do here. Every permission check in the app goes through this class. Owners
/// and Admins do more in Accounts, where workspaces, members and roles are managed.
/// </summary>
public static class WorkspacePermissions
{
    public static bool CanEditContent(WorkspaceRole role) => role is not WorkspaceRole.Viewer;

    public static bool Allows(this WorkspaceRole role, WorkspacePermission permission) =>
        permission is WorkspacePermission.Read || CanEditContent(role);
}

/// <summary>The actions <see cref="WorkspacePermissions"/> rules on, for callers that take one as a value.</summary>
public enum WorkspacePermission
{
    Read,
    EditContent
}
