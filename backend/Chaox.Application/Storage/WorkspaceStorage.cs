using System.Globalization;
using Chaox.Application.Authorization;
using Chaox.Application.Entitlements;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Downloads;
using MediatR;

namespace Chaox.Application.Storage;

/// <summary>What is stored for a workspace, as the database has it.</summary>
public interface IStorageUse
{
    /// <summary>
    /// The bytes of its data files (once per simulation and content, those a sweep keeps included) and of its runs'
    /// recordings, with those of deleted simulations until they are erased.
    /// </summary>
    Task<long> BytesAsync(Guid workspaceId, CancellationToken cancellationToken);
}

/// <summary>
/// A workspace's data files and recordings against its plan's <c>storage_mb</c>. What is under way at the same moment may pass the
/// limit together, each by its own size: the rate limits and the run slots bound how much that can be.
/// </summary>
public sealed class WorkspaceStorage(IStorageUse use, TimeProvider time)
{
    private const long Mega = 1024 * 1024;

    /// <exception cref="LimitReachedException"><paramref name="bytes"/> more would pass the plan's limit.</exception>
    public async Task RequireRoomAsync(Workspace workspace, long bytes, CancellationToken cancellationToken)
    {
        if (bytes == 0 || workspace.PlanAt(time).Limit(EntitlementKeys.Limits.StorageMb) is not { } max)
            return;
        var used = await use.BytesAsync(workspace.Id, cancellationToken);
        if (used + bytes > max * Mega)
            throw new LimitReachedException(EntitlementKeys.Limits.StorageMb, max,
                $"There is no room for this: the workspace's data files and recordings take {Size(used)} of its plan's {Size(max * Mega)}. " +
                "Delete runs, sweeps, data files or simulations to make room, or upgrade. A simulation in the Deleted list still counts: delete it there for good.");
    }

    private static string Size(long bytes) => bytes >= 1024 * Mega
        ? string.Create(CultureInfo.InvariantCulture, $"{bytes / (1024d * Mega):0.##} GB")
        : string.Create(CultureInfo.InvariantCulture, $"{bytes / (double)Mega:0.#} MB");
}

/// <summary>What the workspace's data files and recordings take of its plan, for its members.</summary>
public sealed record GetFilesUsageQuery(Guid UserId, string Slug) : IRequest<FilesUsage>;

public sealed class GetFilesUsageQueryHandler(IAccessControlService access, IStorageUse use, DownloadMeter downloads)
    : IRequestHandler<GetFilesUsageQuery, FilesUsage>
{
    public async Task<FilesUsage> Handle(GetFilesUsageQuery request, CancellationToken cancellationToken)
    {
        var workspace = (await WorkspaceAccess.RequireMemberAsync(
            access, request.UserId, request.Slug, WorkspacePermission.Read, cancellationToken)).Workspace;
        return await downloads.UsageAsync(workspace.ExternalId, await use.BytesAsync(workspace.Id, cancellationToken), cancellationToken);
    }
}
