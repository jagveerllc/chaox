using System.Security.Claims;
using Chaox.Api.Auth;
using Chaox.Application.ComputeReviews;
using Chaox.Application.Entitlements;
using Chaox.Application.Runs;
using Chaox.Domain.Users;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Accounts.Client;
using Jagveer.Platform.Contracts.Accounts;
using Jagveer.Platform.Runtime.Accounts;
using Jagveer.Platform.Runtime.SignIn;
using Jagveer.Platform.Runtime.Workspaces;
using Microsoft.Extensions.Options;

namespace Chaox.Api.Mcp;

/// <summary>What a connected assistant may do now: what the person allowed it, within their role and the workspace's plan.</summary>
/// <param name="Permissions"><c>read</c>, <c>source</c>, <c>write</c> and <c>run</c>.</param>
internal sealed record ConnectorGrant(
    User User, Workspace Workspace, WorkspaceRole Role, string ConnectionId, string ClientId, string ClientName, IReadOnlySet<string> Permissions)
{
    public bool Allows(string permission) => Permissions.Contains(permission);
}

/// <summary>
/// Finds the person and the workspace of a connected assistant, for each of its requests and when the person decides about a
/// run it proposed.
/// </summary>
internal sealed class ConnectorAccess(
    IUserRepository users, IWorkspaceRepository workspaces, ConnectionClient accounts, ConnectionSettings settings, AppInstance app,
    IOptions<CloudRunnerServiceOptions> servers, TimeProvider time, IHttpContextAccessor http) : IConnectionAdmission, IConnectionVerifier
{
    private const string Prefix = "chaox.";

    /// <summary>
    /// What the person can allow. Every connection has the first. The last is listed also where server runs are off: a
    /// connection from before they went off keeps working, without it (<see cref="FindGrantAsync"/>).
    /// </summary>
    public static readonly string[] Permissions = ["chaox.read", "chaox.source", "chaox.write", "chaox.run"];

    public async Task<IEnumerable<Claim>?> AdmitAsync(Connection connection, ClaimedWorkspace workspace, CancellationToken ct)
    {
        if (await FindGrantAsync(connection, workspace, ct) is not { } grant)
            return null;
        http.HttpContext!.Features.Set(grant);
        http.HttpContext.Features.Set(new Caller(grant.User));
        return [];
    }

    public async Task<VerifiedConnection?> VerifyAsync(string connectionId, string sub, CancellationToken ct)
    {
        if (!settings.Enabled || await accounts.FindAsync(connectionId, sub, settings.Url, ct) is not { } connection ||
            WorkspaceClaims.Parse(connection.Workspace, app.Id).Entries is not [var workspace] ||
            await FindGrantAsync(connection, workspace, ct) is not { } grant)
            return null;
        return new VerifiedConnection(grant.User.Id, grant.Workspace, grant.ClientId, grant.ClientName, grant.Allows("run"));
    }

    private async Task<ConnectorGrant?> FindGrantAsync(Connection connection, ClaimedWorkspace now, CancellationToken ct)
    {
        if (await users.GetBySubAsync(connection.AccountSub, ct) is not { } user ||
            (await workspaces.ListForUserAsync(user.Id, ct)).SingleOrDefault(m => m.Workspace.ExternalId == now.Id) is not { } membership)
            return null;
        var plan = membership.Workspace.PlanAt(time);
        now.Require("Chaox", membership.Role.ToString(), membership.Workspace.Revision, plan);

        var permissions = connection.Permissions.Where(p => p.StartsWith(Prefix, StringComparison.Ordinal))
            .Select(p => p[Prefix.Length..]).ToHashSet(StringComparer.Ordinal);
        if (!membership.Role.Allows(WorkspacePermission.EditContent))
            permissions.IntersectWith(["read"]);
        if (!servers.Value.ExecutionEnabled || !plan.HasFeature(EntitlementKeys.Features.Cloud))
            permissions.Remove("run");
        return new ConnectorGrant(user, membership.Workspace, membership.Role, connection.Id, connection.ClientId,
            string.IsNullOrWhiteSpace(connection.ClientName) ? "Connected app" : connection.ClientName, permissions);
    }
}
