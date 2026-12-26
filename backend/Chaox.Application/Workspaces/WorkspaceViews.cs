using Chaox.Domain.Workspaces;
using Jagveer.Platform.Runtime.Workspaces;

namespace Chaox.Application.Workspaces;

/// <summary>Entitlements as the API returns them.</summary>
public sealed record EntitlementsView(string Tier, IReadOnlyList<string> Features, IReadOnlyDictionary<string, int?> Limits, bool Included)
{
    public static EntitlementsView From(WorkspaceEntitlements entitlements) => new(
        entitlements.Tier,
        entitlements.Features.Order(StringComparer.Ordinal).ToList(),
        entitlements.Limits,
        entitlements.Included);
}

/// <summary>
/// A workspace with the caller's role and its entitlements (<c>GET /api/workspaces</c>). <see cref="ExternalId"/> is its id
/// in Accounts (the SPA adds it to account-center links as <c>workspace</c>).
/// </summary>
public sealed record WorkspaceView(
    Guid Id,
    string ExternalId,
    string Slug,
    string Name,
    WorkspaceKind Kind,
    WorkspaceRole Role,
    EntitlementsView Entitlements)
{
    public static WorkspaceView From(Workspace workspace, WorkspaceRole role, WorkspaceEntitlements entitlements) => new(
        workspace.Id,
        workspace.ExternalId,
        workspace.Slug,
        workspace.Name,
        workspace.Kind,
        role,
        EntitlementsView.From(entitlements));

    /// <summary>Personal first, then teams by name: the order of the workspace switcher.</summary>
    public static IReadOnlyList<WorkspaceView> Sorted(IEnumerable<WorkspaceView> workspaces) =>
        workspaces
            .OrderBy(w => w.Kind == WorkspaceKind.Personal ? 0 : 1)
            .ThenBy(w => w.Name, StringComparer.OrdinalIgnoreCase)
            .ThenBy(w => w.Slug, StringComparer.Ordinal)
            .ToList();
}
