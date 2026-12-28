using Chaox.Application.Authorization;
using Chaox.Application.Entitlements;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Downloads;

namespace Chaox.Application.Storage;

/// <summary>
/// Counts what is sent of a workspace's data files and recordings against its plan's <c>monthly_delivery_mb</c>. A signed link is a
/// visitor's: who holds it isn't known.
/// </summary>
public sealed class FileDownloads(
    DownloadMeter meter, IWorkspaceRepository workspaces, IAccessControlService access, TimeProvider time)
{
    /// <param name="userId">Who asks, null for a visitor and for a signed link.</param>
    /// <exception cref="ProblemException">429: the month's downloads are used up, or this visitor's share of what has no limit.</exception>
    public async Task CountAsync(Guid workspaceId, Guid? userId, long bytes, CancellationToken cancellationToken)
    {
        if (await workspaces.GetByIdAsync(workspaceId, cancellationToken) is not { } workspace)
            return;
        var limit = DownloadMeter.LimitOf(workspace.PlanAt(time));
        var member = userId is { } id && await access.GetMembershipAsync(id, workspaceId, cancellationToken) is not null;
        await meter.CountAsync(workspace.ExternalId, limit, member, bytes, cancellationToken);
    }
}
