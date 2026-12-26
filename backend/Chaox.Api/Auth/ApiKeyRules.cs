using Chaox.Application.Authorization;
using Chaox.Domain.Users;
using Chaox.Domain.Workspaces;
using Chaox.Infrastructure.Database;
using Jagveer.Platform.Runtime.Keys;
using Microsoft.EntityFrameworkCore;

namespace Chaox.Api.Auth;

/// <summary>
/// What people's API keys may do (<c>Bearer chx_…</c>, docs/CONTRACTS.md C13). Membership and role are checked again on every
/// request, as for anyone who is signed in.
/// </summary>
internal sealed class ApiKeyRules(ChaoxDbContext db, IUserRepository users, IAccessControlService access) : IApiKeyRules
{
    /// <summary>Every key starts with this.</summary>
    public const string Prefix = "chx_";

    public async Task<KeyPermit?> FindAsync(string sub, string workspace, bool making, CancellationToken ct)
    {
        if (await users.GetBySubAsync(sub, ct) is not { } user || await access.GetMembershipAsync(user.Id, workspace, ct) is not { } membership)
            return null;
        if (making)
            access.EnsureUsable(membership.Workspace);
        return new KeyPermit(membership.Workspace.ExternalId,
            membership.Role.Allows(WorkspacePermission.EditContent) ? AgentScopes.All : [AgentScopes.Read],
            ManagesAll: membership.Role is WorkspaceRole.Owner or WorkspaceRole.Admin);
    }

    public async Task<IReadOnlyDictionary<string, string>> ReadNamesAsync(IReadOnlyCollection<string> subs, CancellationToken ct) =>
        await db.Users.Where(u => subs.Contains(u.Sub)).ToDictionaryAsync(u => u.Sub, u => u.Name ?? "A member", ct);
}
