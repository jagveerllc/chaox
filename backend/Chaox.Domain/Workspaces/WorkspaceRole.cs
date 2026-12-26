namespace Chaox.Domain.Workspaces;

/// <summary>
/// A member's role in a workspace, highest first. The same four roles exist in every app.
/// <list type="bullet">
/// <item><see cref="Owner"/> and <see cref="Admin"/>: the same as <see cref="Member"/> here, and more in Accounts.</item>
/// <item><see cref="Member"/>: create, edit and delete content in the workspace, and use metered features.</item>
/// <item><see cref="Viewer"/>: read only.</item>
/// </list>
/// What each role may do is decided in one place, <see cref="WorkspacePermissions"/>.
/// </summary>
public enum WorkspaceRole
{
    Owner,
    Admin,
    Member,
    Viewer
}

/// <summary>Kinds of workspace.</summary>
public enum WorkspaceKind
{
    /// <summary>Every account has exactly one. Its only member is its Owner; it can't be shared or deleted.</summary>
    Personal,

    /// <summary>A shared workspace with members (the UI says "team").</summary>
    Team
}
