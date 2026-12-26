using Chaox.Domain;
using Chaox.Domain.Runs;
using Chaox.Infrastructure.Database;
using Jagveer.Platform.Contracts;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;

namespace Chaox.Infrastructure.Simulations;

public sealed class RunRepository(ChaoxDbContext dbContext, ILogger<RunRepository> logger) : IRunRepository
{
    private static readonly RunStatus[] Active = [RunStatus.Queued, RunStatus.Running];
    private static readonly RunStatus[] Ended =
        [RunStatus.Completed, RunStatus.TimeLimit, RunStatus.Failed, RunStatus.Canceled, RunStatus.Error];

    public Task<Run?> GetByIdAsync(Guid id, CancellationToken ct = default) =>
        dbContext.Runs.FirstOrDefaultAsync(r => r.Id == id, ct);

    public Task<ListPage<Run>> ListBySimulationAsync(
        Guid simulationId, string? cursor, int? limit, bool savedCodeOnly = false, Guid? sweepId = null, RunListFilter? filter = null,
        CancellationToken ct = default) =>
        // Newest first from an index: IX_Runs_Simulation_NoSweep for runs of no sweep, else IX_Runs_SimulationId_SweepId_CreatedAtUtc.
        Filtered(dbContext.Runs.AsNoTracking(), filter)
            .Where(r => r.SimulationId == simulationId)
            // Keep the public predicate in sync with RunAccess.IsOpenToAsync (the caller has checked the simulation) and apply it before paging or search.
            .Where(r => !savedCodeOnly || (r.PublicationVerified && r.SweepId == null &&
                (r.Kind == RunKind.Quick || r.Kind == RunKind.Batch) &&
                dbContext.Simulations.Any(s => s.Id == simulationId && s.IsPublic &&
                    s.Versions.Any(v => v.Id == r.SimulationVersionId && v.IsPublished))))
            .Where(r => r.SweepId == sweepId)
            .NewestFirstAsync(cursor, limit, ct);

    public Task<ListPage<Run>> ListByWorkspaceAsync(
        Guid workspaceId, bool scratchOnly, string? cursor, int? limit, Guid? sweepId = null, RunListFilter? filter = null,
        CancellationToken ct = default) =>
        // Likewise: IX_Runs_Workspace_NoSweep, else IX_Runs_WorkspaceId_SweepId_CreatedAtUtc.
        Filtered(dbContext.Runs.AsNoTracking(), filter)
            .Where(r => r.WorkspaceId == workspaceId &&
                (r.SimulationId == null || (!scratchOnly && dbContext.Simulations.Any(s => s.Id == r.SimulationId))))
            // A sweep's runs are listed with it (C15), not among the others; sweepId null keeps runs of no sweep.
            .Where(r => r.SweepId == sweepId)
            .NewestFirstAsync(cursor, limit, ct);

    /// <summary>
    /// The runs <paramref name="filter"/> keeps. The search is a case-insensitive substring of the name or the note
    /// (PostgreSQL: <c>strpos(lower(...), lower(@search)) &gt; 0</c>, so <c>%</c> and <c>_</c> are plain characters).
    /// </summary>
    private static IQueryable<Run> Filtered(IQueryable<Run> runs, RunListFilter? filter)
    {
        if (filter is null || filter.IsEmpty)
            return runs;
        if (filter.Statuses is { Count: > 0 } statuses)
        {
            var list = statuses.Distinct().ToList();
            runs = runs.Where(r => list.Contains(r.Status));
        }
        if (filter.Kinds is { Count: > 0 } kinds)
        {
            var list = kinds.Distinct().ToList();
            runs = runs.Where(r => list.Contains(r.Kind));
        }
        if (filter.Origins is { Count: > 0 } origins)
        {
            var list = origins.Distinct().ToList();
            runs = runs.Where(r => list.Contains(r.Origin));
        }
        if (filter.Search?.Trim() is { Length: > 0 } search)
        {
            var term = search.ToLower();
            runs = runs.Where(r => (r.Name != null && r.Name.ToLower().Contains(term)) ||
                                   (r.Note != null && r.Note.ToLower().Contains(term)));
        }
        return runs;
    }

    public async Task<IReadOnlyList<Run>> GetAllBySimulationAsync(Guid simulationId, CancellationToken ct = default) =>
        await dbContext.Runs.AsNoTracking().Where(r => r.SimulationId == simulationId).ToListAsync(ct);

    public async Task<IReadOnlyList<Guid>> GetActiveRunIdsAsync(DateTime createdBefore, CancellationToken ct = default) =>
        await dbContext.Runs
            .AsNoTracking()
            .Where(r => Active.Contains(r.Status) && r.CreatedAtUtc < createdBefore)
            .OrderBy(r => r.CreatedAtUtc)
            .Select(r => r.Id)
            .ToListAsync(ct);

    public Task<int> CountActiveInWorkspaceAsync(Guid workspaceId, CancellationToken ct = default) =>
        dbContext.Runs.CountAsync(r => r.WorkspaceId == workspaceId && Active.Contains(r.Status), ct);

    public async Task<IReadOnlyList<Guid>> GetUnsettledEndedRunIdsAsync(DateTime endedBeforeUtc, CancellationToken ct = default) =>
        await dbContext.Runs
            .AsNoTracking()
            .Where(r => r.UsageSettledAtUtc == null && r.CompletedAtUtc != null && r.CompletedAtUtc < endedBeforeUtc)
            .Where(r => Ended.Contains(r.Status))
            .OrderBy(r => r.CompletedAtUtc)
            .Select(r => r.Id)
            .ToListAsync(ct);

    public async Task<IReadOnlyList<Guid>> GetActiveRunIdsWithReservationsRenewedBeforeAsync(
        DateTime renewedBeforeUtc, CancellationToken ct = default) =>
        await dbContext.Runs
            .AsNoTracking()
            .Where(r => r.UsageReservationId != null && r.UsageReservationRenewedAtUtc < renewedBeforeUtc &&
                        r.UsageReservationExtendRefusedAtUtc == null)
            .Where(r => Active.Contains(r.Status))
            .OrderBy(r => r.UsageReservationRenewedAtUtc)
            .Select(r => r.Id)
            .ToListAsync(ct);

    public async Task<IReadOnlyList<RetentionKey>> GetExpiredRunsAsync(
        DateTime beforeUtc, int limit, RetentionKey? after, CancellationToken ct = default)
    {
        var expired = dbContext.Runs.AsNoTracking()
            .Where(r => r.ExpiresAtUtc != null && r.ExpiresAtUtc < beforeUtc && r.UsageSettledAtUtc != null)
            .Where(r => Ended.Contains(r.Status));
        if (after is not null)
            expired = expired.Where(r => r.ExpiresAtUtc > after.ExpiresAtUtc ||
                (r.ExpiresAtUtc == after.ExpiresAtUtc && r.Id.CompareTo(after.Id) > 0));

        return await expired.OrderBy(r => r.ExpiresAtUtc).ThenBy(r => r.Id)
            .Take(limit)
            .Select(r => new RetentionKey(r.Id, r.ExpiresAtUtc!.Value))
            .ToListAsync(ct);
    }

    public async Task AddAsync(Run run, CancellationToken ct = default)
    {
        logger.LogDebug("Adding run {RunId} of simulation {SimulationId}", run.Id, run.SimulationId);
        await dbContext.Runs.AddAsync(run, ct);
    }

    public bool IsSaved(Run run) =>
        dbContext.Entry(run).State is EntityState.Unchanged or EntityState.Modified;

    public Task<bool> ExistsAsync(Guid id, CancellationToken ct = default) =>
        dbContext.Runs.AsNoTracking().AnyAsync(r => r.Id == id, ct);

    public async Task<bool> ReloadAsync(Run run, CancellationToken ct = default)
    {
        var entry = dbContext.Entry(run);
        if (entry.State == EntityState.Detached)
            return false;
        await entry.ReloadAsync(ct);
        return entry.State != EntityState.Detached;
    }

    public async Task<bool> DeleteAsync(Guid runId, CancellationToken ct = default) =>
        await DeleteWhereAsync(r => r.Id == runId, ct) > 0;

    /// <summary>
    /// Deletes at once, whatever the rows' state is by now (no row-version check), and stops tracking them so a later
    /// save doesn't try to update them.
    /// </summary>
    private async Task<int> DeleteWhereAsync(System.Linq.Expressions.Expression<Func<Run, bool>> predicate, CancellationToken ct)
    {
        var deleted = await dbContext.Runs.Where(predicate).ExecuteDeleteAsync(ct);
        var matches = predicate.Compile();
        foreach (var entry in dbContext.ChangeTracker.Entries<Run>().Where(e => matches(e.Entity)).ToList())
            entry.State = EntityState.Detached;
        return deleted;
    }

    public Task SaveChangesAsync(CancellationToken ct = default) =>
        // A run changed by someone else since it was read (its xmin differs) is reloaded and the save throws
        // ConcurrencyConflictException instead of overwriting the other change.
        EfConcurrency.SaveChangesAsync(dbContext, ct);
}
