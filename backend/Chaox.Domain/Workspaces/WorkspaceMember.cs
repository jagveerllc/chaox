namespace Chaox.Domain.Workspaces;

/// <summary>An account's membership of a workspace, with its role.</summary>
public class WorkspaceMember
{
    public Guid WorkspaceId { get; private set; }
    public Guid UserId { get; private set; }
    public WorkspaceRole Role { get; private set; }
    public DateTime JoinedAtUtc { get; private set; }

    private WorkspaceMember() { } // For EF Core

    public WorkspaceMember(Guid workspaceId, Guid userId, WorkspaceRole role)
    {
        if (workspaceId == Guid.Empty)
            throw new ArgumentException("Workspace id is required", nameof(workspaceId));
        if (userId == Guid.Empty)
            throw new ArgumentException("User id is required", nameof(userId));

        WorkspaceId = workspaceId;
        UserId = userId;
        Role = role;
        JoinedAtUtc = DateTime.UtcNow;
    }

    public void SetRole(WorkspaceRole role)
    {
        Role = role;
    }
}
