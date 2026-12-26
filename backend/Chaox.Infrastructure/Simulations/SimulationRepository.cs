using System.Linq.Expressions;
using Chaox.Domain;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Workspaces;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Database;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;

namespace Chaox.Infrastructure.Simulations;

public sealed class SimulationRepository(
    ChaoxDbContext dbContext,
    Makers makers,
    ILogger<SimulationRepository> logger
) : ISimulationRepository
{
    private readonly ChaoxDbContext _dbContext = dbContext;
    private readonly ILogger<SimulationRepository> _logger = logger;

    public async Task AddAsync(Simulation simulation, CancellationToken cancellationToken = default)
    {
        _logger.LogDebug("Adding simulation {SimulationId} to workspace {WorkspaceId}", simulation.Id, simulation.WorkspaceId);
        await _dbContext.Simulations.AddAsync(simulation, cancellationToken);
    }

    /// <summary>What someone deleted and can still restore.</summary>
    private IQueryable<Simulation> Deleted(DateTime nowUtc) =>
        _dbContext.Simulations.IgnoreQueryFilters().Where(s => s.EraseAtUtc > nowUtc);

    public Task<Simulation?> GetDeletedAsync(Guid id, DateTime nowUtc, CancellationToken cancellationToken = default) =>
        Deleted(nowUtc).AsNoTracking().FirstOrDefaultAsync(s => s.Id == id, cancellationToken);

    public Task<ListPage<DeletedSimulation>> ListDeletedAsync(
        Guid workspaceId, DateTime nowUtc, string? cursor, int? limit, CancellationToken cancellationToken = default) =>
        LastDeleted.PageAsync(Deleted(nowUtc).Where(s => s.WorkspaceId == workspaceId),
            s => new DeletedSimulation(s.Id, s.Name, s.EraseAtUtc!.Value), cursor, limit, cancellationToken);

    private static readonly ListOrder<Simulation> LastDeleted =
        ListOrder<Simulation>.ByDescending(s => s.EraseAtUtc!.Value).ThenByDescending(s => s.Id);

    public async Task<IReadOnlyList<RetentionKey>> GetExpiredAsync(
        DateTime beforeUtc, int limit, RetentionKey? after, CancellationToken cancellationToken = default)
    {
        var expired = _dbContext.Simulations.IgnoreQueryFilters().Where(s => s.EraseAtUtc <= beforeUtc);
        if (after is not null)
            expired = expired.Where(s => s.EraseAtUtc > after.ExpiresAtUtc ||
                (s.EraseAtUtc == after.ExpiresAtUtc && s.Id.CompareTo(after.Id) > 0));
        return await expired.OrderBy(s => s.EraseAtUtc).ThenBy(s => s.Id).Take(limit)
            .Select(s => new RetentionKey(s.Id, s.EraseAtUtc!.Value)).ToListAsync(cancellationToken);
    }

    public async Task EraseAsync(Simulation simulation, Func<Task> alsoErase, CancellationToken cancellationToken = default)
    {
        _logger.LogDebug("Erasing simulation {SimulationId}", simulation.Id);
        // A sweep that is still there keeps its simulation, pinned files and results until the next attempt, as a run does.
        if (await _dbContext.Sweeps.AnyAsync(s => s.SimulationId == simulation.Id, cancellationToken))
            throw new Chaox.Domain.ForeignKeyConstraintException();
        // The row first, in a transaction that stays open while the rest goes: a run that still refers to it fails the
        // delete before anything else is deleted. If the rest can't be deleted, the row is rolled back.
        await using var transaction = await _dbContext.Database.BeginTransactionAsync(cancellationToken);
        _dbContext.Simulations.Remove(simulation);
        await EfConcurrency.SaveChangesAsync(_dbContext, cancellationToken);
        await alsoErase();
        await transaction.CommitAsync(cancellationToken);
    }

    public async Task<Simulation?> GetByIdAsync(Guid id, CancellationToken cancellationToken = default)
    {
        _logger.LogDebug("Fetching simulation {SimulationId}", id);
        return await _dbContext.Simulations
            .Include(s => s.Versions)
            .FirstOrDefaultAsync(s => s.Id == id, cancellationToken);
    }

    public Task<Simulation?> GetWithoutVersionsAsync(Guid id, CancellationToken cancellationToken = default) =>
        _dbContext.Simulations.AsNoTracking().FirstOrDefaultAsync(s => s.Id == id, cancellationToken);

    public Task LoadCodeAsync(SimulationVersion version, CancellationToken cancellationToken = default) =>
        version.Code is null
            ? _dbContext.Entry(version).Reference(v => v.Code).LoadAsync(cancellationToken)
            : Task.CompletedTask;

    public async Task<ListPage<SimulationListItem>> ListPublicAsync(
        Guid? userId, string? cursor, int? limit, GalleryFilter? filter = null, GallerySort sort = GallerySort.Newest,
        CancellationToken cancellationToken = default)
    {
        var shown = Shown(await OpenToAsync(userId, cancellationToken, filter?.Following == true));
        return await PageAsync(Filtered(shown, filter), sort, draftsCount: false, cursor, limit, cancellationToken);
    }

    public async Task<IReadOnlyList<(Guid Id, DateTime UpdatedAtUtc)>> ListPublicPagesAsync(int limit, CancellationToken cancellationToken = default)
    {
        var pages = await Shown(await OpenToAsync(null, cancellationToken))
            .OrderByDescending(x => x.Version.LastUpdatedAtUtc).ThenBy(x => x.Simulation.Id).Take(limit)
            .Select(x => new { x.Simulation.Id, x.Version.LastUpdatedAtUtc }).ToListAsync(cancellationToken);
        return [.. pages.Select(page => (page.Id, page.LastUpdatedAtUtc))];
    }

    /// <summary>What <see cref="IsOpenToAsync"/> says, as a query. <c>ContentAccess.IsOpenToAsync</c> says it of one that is loaded.</summary>
    private async Task<IQueryable<Simulation>> OpenToAsync(Guid? userId, CancellationToken cancellationToken, bool followed = false)
    {
        var workspaces = await makers.SeenByAsync(userId, followed, cancellationToken);
        return _dbContext.Simulations.AsNoTracking().Where(s =>
            s.IsPublic && s.HiddenAtUtc == null && s.Versions.Any(v => v.IsPublished) && workspaces.Contains(s.WorkspaceId));
    }

    public Task<ListPage<SimulationListItem>> ListByWorkspaceAsync(
        Guid workspaceId, string? cursor, int? limit, GalleryFilter? filter = null, GallerySort sort = GallerySort.Newest,
        CancellationToken cancellationToken = default)
    {
        var shown = Shown(_dbContext.Simulations.AsNoTracking().Where(s => s.WorkspaceId == workspaceId));
        return PageAsync(Filtered(shown, filter), sort, draftsCount: true, cursor, limit, cancellationToken);
    }

    private Task<ListPage<SimulationListItem>> PageAsync(
        IQueryable<ShownVersion> shown, GallerySort sort, bool draftsCount, string? cursor, int? limit, CancellationToken cancellationToken) =>
        (sort switch { GallerySort.Updated => LastSaved, GallerySort.Forks => MostCopied, _ => Newest })
            .PageAsync(Listed(shown, draftsCount), Item(draftsCount), cursor, limit, cancellationToken);

    public Task<int> CountForksAsync(Guid simulationId, CancellationToken cancellationToken = default) =>
        _dbContext.Simulations.CountAsync(s => s.ForkedFromId == simulationId, cancellationToken);

    public async Task<int> MakePrivateInWorkspaceAsync(Guid workspaceId, CancellationToken cancellationToken = default)
    {
        // Loaded and saved, as SetVisibility decides what goes with it. A team has at most its simulations limit.
        var shown = await _dbContext.Simulations.Where(s => s.WorkspaceId == workspaceId && s.IsPublic).ToListAsync(cancellationToken);
        foreach (var simulation in shown)
            simulation.SetVisibility(false);
        // Its classes too, with their links to copies elsewhere.
        var classes = await _dbContext.Classes
            .Where(c => _dbContext.Simulations.Any(s => s.Id == c.SimulationId && s.WorkspaceId == workspaceId)).ToListAsync(cancellationToken);
        var classIds = classes.Select(c => (Guid?)c.Id).ToList();
        _dbContext.SecretLinks.RemoveRange(await _dbContext.SecretLinks
            .Where(link => classIds.Contains(link.ClassId) ||
                           _dbContext.Simulations.Any(s => s.Id == link.SimulationId && s.WorkspaceId == workspaceId)).ToListAsync(cancellationToken));
        _dbContext.Classes.RemoveRange(classes);
        await _dbContext.SaveChangesAsync(cancellationToken);
        return shown.Count;
    }

    /// <summary>The simulations whose shown version matches the filter (see <see cref="GalleryFilter"/>).</summary>
    private IQueryable<ShownVersion> Filtered(IQueryable<ShownVersion> shown, GalleryFilter? filter)
    {
        filter ??= GalleryFilter.None;
        foreach (var package in filter.Packages.Distinct(StringComparer.Ordinal))
        {
            // The stored form is names separated by single spaces, so a padded name matches only that name.
            var padded = " " + package + " ";
            shown = shown.Where(x => (" " + x.Version.Packages + " ").Contains(padded));
        }
        if (filter.HasDataFiles is { } hasData)
            shown = shown.Where(x => x.Version.DataFiles.Any() == hasData);
        if (filter.Author is { } author)
            shown = shown.Where(x => _dbContext.Workspaces.Any(w => w.Id == x.Simulation.WorkspaceId && w.ExternalId == author));
        foreach (var word in GalleryFilter.Words(filter.Query))
            shown = shown.Where(x => x.Simulation.Name.ToLower().Contains(word)
                                     || (x.Simulation.Description != null && x.Simulation.Description.ToLower().Contains(word)));
        return shown;
    }

    public async Task<IReadOnlyList<SimulationSearchItem>> SearchAsync(
        Guid? workspaceId, Guid? userId, string? query, int limit, GalleryFilter? filter = null, CancellationToken cancellationToken = default)
    {
        var simulations = workspaceId is { } id
            ? _dbContext.Simulations.AsNoTracking().Where(s => s.WorkspaceId == id)
            : await OpenToAsync(userId, cancellationToken);
        filter = (filter ?? GalleryFilter.None) with { Query = query };

        return await Filtered(Shown(simulations), filter)
            .OrderByDescending(x => workspaceId == null ? x.Version.LastUpdatedAtUtc : x.Simulation.Versions.Max(v => v.LastUpdatedAtUtc))
            .ThenBy(x => x.Simulation.Id)
            .Take(Math.Clamp(limit, 1, 100))
            .Select(x => new SimulationSearchItem(
                x.Simulation.Id, x.Simulation.WorkspaceId, x.Simulation.Name, x.Simulation.Description, x.Simulation.IsPublic,
                workspaceId == null ? x.Version.LastUpdatedAtUtc : x.Simulation.Versions.Max(v => v.LastUpdatedAtUtc),
                x.Simulation.ThumbnailSha256))
            .ToListAsync(cancellationToken);
    }

    public Task<int> CountByWorkspaceAsync(Guid workspaceId, CancellationToken cancellationToken = default) =>
        _dbContext.Simulations.CountAsync(s => s.WorkspaceId == workspaceId, cancellationToken);

    public Task<T> ExecuteLockedAsync<T>(Guid workspaceId, Func<Task<T>> action, CancellationToken cancellationToken = default) =>
        WorkspaceLock.ExecuteAsync(_dbContext, workspaceId, action, cancellationToken);

    public Task<T> ExecuteDataLockedAsync<T>(
        Guid simulationId, Func<Simulation, Task<T>> action, CancellationToken cancellationToken = default, bool evenDeleted = false) =>
        SimulationDataLock.ExecuteAsync(_dbContext, simulationId, async () =>
        {
            // What this context read before the lock may be stale: read the simulation again.
            _dbContext.ChangeTracker.Clear();
            var simulations = evenDeleted ? _dbContext.Simulations.IgnoreQueryFilters() : _dbContext.Simulations;
            var simulation = await simulations.Include(s => s.Versions).FirstOrDefaultAsync(s => s.Id == simulationId, cancellationToken)
                             ?? throw new RuleException(404, "Simulation not found.");
            await LoadCodeAsync(simulation.GetCurrentVersion(), cancellationToken);
            return await action(simulation);
        }, cancellationToken);

    /// <summary>A simulation with the version lists show: its latest published one, or the editable one before any.</summary>
    /// <remarks>Initialized by members, not a constructor, so EF Core can translate what queries read from it.</remarks>
    private sealed class ShownVersion
    {
        public required Simulation Simulation { get; init; }
        public required SimulationVersion Version { get; init; }
    }

    /// <summary>Each simulation with the version lists describe (every simulation has one: its editable version).</summary>
    private static IQueryable<ShownVersion> Shown(IQueryable<Simulation> simulations) =>
        from s in simulations
        from v in s.Versions.OrderByDescending(v => v.IsPublished).ThenByDescending(v => v.VersionNumber).Take(1)
        select new ShownVersion { Simulation = s, Version = v };

    /// <summary>A shown version with what list items add to it, so queries can sort by those.</summary>
    private sealed class ListedVersion
    {
        public required Simulation Simulation { get; init; }
        public required SimulationVersion Version { get; init; }
        public required DateTime UpdatedAtUtc { get; init; }
        public required int ForkCount { get; init; }
    }

    // Equal ones newest first.
    private static readonly ListOrder<ListedVersion> Newest =
        ListOrder<ListedVersion>.ByDescending(x => x.Simulation.CreatedAtUtc).ThenBy(x => x.Simulation.Id);
    private static readonly ListOrder<ListedVersion> LastSaved = ListOrder<ListedVersion>
        .ByDescending(x => x.UpdatedAtUtc).ThenByDescending(x => x.Simulation.CreatedAtUtc).ThenBy(x => x.Simulation.Id);
    private static readonly ListOrder<ListedVersion> MostCopied = ListOrder<ListedVersion>
        .ByDescending(x => x.ForkCount).ThenByDescending(x => x.Simulation.CreatedAtUtc).ThenBy(x => x.Simulation.Id);

    /// <summary>
    /// <c>UpdatedAtUtc</c> is the shown version's last save, or with <paramref name="draftsCount"/> any version's (a
    /// workspace's own list, where a draft's saves count; the gallery shows published code only).
    /// </summary>
    private IQueryable<ListedVersion> Listed(IQueryable<ShownVersion> shown, bool draftsCount)
    {
        var all = _dbContext.Simulations;
        return draftsCount
            ? shown.Select(x => new ListedVersion
            {
                Simulation = x.Simulation,
                Version = x.Version,
                UpdatedAtUtc = x.Simulation.Versions.Max(v => v.LastUpdatedAtUtc),
                ForkCount = all.Count(f => f.ForkedFromId == x.Simulation.Id),
            })
            : shown.Select(x => new ListedVersion
            {
                Simulation = x.Simulation,
                Version = x.Version,
                UpdatedAtUtc = x.Version.LastUpdatedAtUtc,
                ForkCount = all.Count(f => f.ForkedFromId == x.Simulation.Id),
            });
    }

    /// <summary>What lists say of a simulation.</summary>
    private static Expression<Func<ListedVersion, SimulationListItem>> Item(bool draftsCount) => x => new SimulationListItem(
        x.Simulation.Id,
        x.Simulation.WorkspaceId,
        x.Simulation.CreatedByUserId,
        x.Simulation.Name,
        x.Simulation.CreatedAtUtc,
        draftsCount ? x.Simulation.Versions.Count : x.Simulation.Versions.Count(v => v.IsPublished),
        x.Simulation.IsPublic,
        x.Version.Packages,
        x.Version.DataFiles.Any(),
        x.Simulation.ThumbnailSha256,
        x.Simulation.Description,
        x.ForkCount,
        x.UpdatedAtUtc,
        x.Simulation.Versions.Count(v => v.IsPublished),
        x.Simulation.HiddenAtUtc != null);

    public async Task<SimulationListItem?> GetPublicSummaryAsync(Guid id, int? versionNumber, CancellationToken cancellationToken = default) =>
        await Listed(Shown((await OpenToAsync(null, cancellationToken)).Where(s => s.Id == id &&
                s.Versions.Any(v => v.IsPublished && (versionNumber == null || v.VersionNumber == versionNumber)))), draftsCount: false)
            .Select(Item(draftsCount: false)).FirstOrDefaultAsync(cancellationToken);

    public async Task<bool> IsOpenToAsync(Guid id, Guid? userId, CancellationToken cancellationToken = default) =>
        await (await OpenToAsync(userId, cancellationToken)).AnyAsync(s => s.Id == id, cancellationToken);

    public Task SaveChangesAsync(CancellationToken cancellationToken = default)
    {
        _logger.LogDebug("Saving simulation changes");
        return _dbContext.SaveChangesAsync(cancellationToken);
    }
}

