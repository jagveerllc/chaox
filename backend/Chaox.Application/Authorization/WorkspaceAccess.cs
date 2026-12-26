using Chaox.Domain.Users;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Contracts.Problems;

namespace Chaox.Application.Authorization;

/// <summary>The caller and their membership of a workspace.</summary>
public sealed record WorkspaceCaller(User User, Workspace Workspace, WorkspaceRole Role);

/// <summary>
/// Shared workspace authorization for workspace-scoped handlers. A workspace the caller isn't a member of is not
/// found; a member whose role doesn't allow the action gets 403. That the plan includes Chaox is checked by the
/// <c>/api/workspaces/{slug}</c> routes before the handler runs.
/// </summary>
public static class WorkspaceAccess
{
    public static async Task<WorkspaceCaller> RequireAsync(
        IUserRepository users,
        IAccessControlService access,
        string? requesterSub,
        string slug,
        WorkspacePermission permission,
        CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(requesterSub))
            throw new RuleException(403, "Authentication is required.");

        var user = await users.GetBySubAsync(requesterSub, cancellationToken)
                   ?? throw new RuleException(403, "User not found.");

        var membership = await access.GetMembershipAsync(user.Id, slug, cancellationToken)
                         ?? throw new RuleException(404, "Workspace not found.");

        if (!membership.Role.Allows(permission))
            throw new RuleException(403, "Viewers can't change content in this workspace.");

        return new WorkspaceCaller(user, membership.Workspace, membership.Role);
    }

    /// <summary>
    /// The caller's (by user id) membership of the workspace with this slug, for creating content there: not found
    /// unless a member, 403 unless the role allows <paramref name="permission"/>, and the workspace must be usable.
    /// </summary>
    public static async Task<WorkspaceMembership> RequireMemberAsync(
        IAccessControlService access,
        Guid userId,
        string slug,
        WorkspacePermission permission,
        CancellationToken cancellationToken)
    {
        var membership = await access.GetMembershipAsync(userId, slug, cancellationToken)
                         ?? throw new RuleException(404, "Workspace not found.");
        access.EnsureUsable(membership.Workspace);
        if (!membership.Role.Allows(permission))
            throw new RuleException(403, "Viewers can't change content in this workspace.");
        return membership;
    }
}
