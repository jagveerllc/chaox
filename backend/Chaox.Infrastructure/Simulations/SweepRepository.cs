using Chaox.Domain;
using Chaox.Domain.Runs;
using Chaox.Domain.Sweeps;
using Chaox.Infrastructure.Database;
using Jagveer.Platform.Contracts;
using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Simulations;

/// <summary>Sweeps and their recorded results, in the simulations context next to the runs they start.</summary>
public sealed class SweepRepository(ChaoxDbContext dbContext) : ISweepRepository
{
    private static readonly RunStatus[] Active = [RunStatus.Queued, RunStatus.Running];
    private static readonly RunStatus[] Ended =
        [RunStatus.Completed, RunStatus.TimeLimit, RunStatus.Failed, RunStatus.Canceled, RunStatus.Error];
    private static readonly SweepStatus[] SweepEnded =
        [SweepStatus.Completed, SweepStatus.Partial, SweepStatus.Canceled, SweepStatus.Failed];

    /// <summary>The sweeps people may see (see <see cref="Sweep.ExpiresAtUtc"/>): not those of a deleted simulation.</summary>
    private IQueryable<Sweep> Visible()
    {
        var now = DateTime.UtcNow;
        return dbContext.Sweeps.Where(s => (s.ExpiresAtUtc == null || s.ExpiresAtUtc > now || !SweepEnded.Contains(s.Status)) &&
            (s.SimulationId == null || dbContext.Simulations.Any(x => x.Id == s.SimulationId)));
    }

    public Task<Sweep?> FindAsync(Guid id, CancellationToken ct = default) => Visible().FirstOrDefaultAsync(s => s.Id == id, ct);

    public Task<Sweep?> GetByIdAsync(Guid id, CancellationToken ct = default) =>
        dbContext.Sweeps.FirstOrDefaultAsync(s => s.Id == id, ct);

    public async Task<bool> ReferencesDataObjectAsync(Guid simulationId, string sha256, Guid? excludingSweep, CancellationToken ct = default) =>
        await dbContext.Sweeps.AnyAsync(s => s.SimulationId == simulationId && s.Id != excludingSweep &&
            s.DataFiles.Any(f => f.Sha256 == sha256), ct) ||
        await dbContext.Runs.AnyAsync(r => r.SimulationId == simulationId && Active.Contains(r.Status) &&
            r.InputHashes.Contains(sha256), ct);

    public Task<ListPage<Sweep>> ListBySimulationAsync(
        Guid simulationId, string? cursor, int? limit, bool savedCodeOnly, CancellationToken ct = default) =>
        Visible().AsNoTracking()
            .Where(s => s.SimulationId == simulationId && (!savedCodeOnly || s.SimulationVersionId != null))
            .NewestFirstAsync(cursor, limit, ct);

    public Task<ListPage<Sweep>> ListByWorkspaceAsync(
        Guid workspaceId, bool scratchOnly, string? cursor, int? limit, CancellationToken ct = default) =>
        Visible().AsNoTracking()
            .Where(s => s.WorkspaceId == workspaceId && (!scratchOnly || s.SimulationId == null))
            .NewestFirstAsync(cursor, limit, ct);

    public async Task<IReadOnlyList<Sweep>> GetAllBySimulationAsync(Guid simulationId, CancellationToken ct = default) =>
        await dbContext.Sweeps.AsNoTracking().Where(s => s.SimulationId == simulationId).ToListAsync(ct);

    public async Task<IReadOnlyList<SweepWork>> GetPendingAsync(CancellationToken ct = default) =>
        await dbContext.Sweeps.AsNoTracking()
            .Where(s => !s.ResultsComplete)
            .OrderBy(s => s.CreatedAtUtc)
            .Select(s => new SweepWork(s.Id, s.WorkspaceId, s.CreatedByUserId, s.Status, s.CreatedAtUtc, s.NextIndex, s.Total))
            .ToListAsync(ct);

    public async Task<IReadOnlyList<RetentionKey>> GetExpiredAsync(
        DateTime beforeUtc, int limit, RetentionKey? after, CancellationToken ct = default)
    {
        var expired = dbContext.Sweeps.AsNoTracking()
            .Where(s => s.ExpiresAtUtc != null && s.ExpiresAtUtc < beforeUtc && SweepEnded.Contains(s.Status));
        if (after is not null)
            expired = expired.Where(s => s.ExpiresAtUtc > after.ExpiresAtUtc ||
                (s.ExpiresAtUtc == after.ExpiresAtUtc && s.Id.CompareTo(after.Id) > 0));

        return await expired.OrderBy(s => s.ExpiresAtUtc).ThenBy(s => s.Id)
            .Take(limit)
            .Select(s => new RetentionKey(s.Id, s.ExpiresAtUtc!.Value))
            .ToListAsync(ct);
    }

    public async Task<IReadOnlyDictionary<Guid, int>> CountActiveChildrenAsync(
        IReadOnlyCollection<Guid> sweepIds, CancellationToken ct = default)
    {
        if (sweepIds.Count == 0)
            return new Dictionary<Guid, int>();
        var ids = sweepIds.Distinct().ToList();
        var counts = await dbContext.Runs.AsNoTracking()
            .Where(r => r.SweepId != null && ids.Contains(r.SweepId.Value) && Active.Contains(r.Status))
            .GroupBy(r => r.SweepId!.Value)
            .Select(g => new { Id = g.Key, Count = g.Count() })
            .ToListAsync(ct);
        return counts.ToDictionary(c => c.Id, c => c.Count);
    }

    public async Task<RunningSweep?> GetBusiestInWorkspaceAsync(Guid workspaceId, CancellationToken ct = default)
    {
        var busiest = await dbContext.Runs.AsNoTracking()
            .Where(r => r.WorkspaceId == workspaceId && r.SweepId != null && Active.Contains(r.Status))
            .GroupBy(r => r.SweepId!.Value)
            .Select(g => new { Id = g.Key, Count = g.Count() })
            .OrderByDescending(g => g.Count).ThenBy(g => g.Id)
            .FirstOrDefaultAsync(ct);
        if (busiest is null)
            return null;
        var name = await dbContext.Sweeps.AsNoTracking().Where(s => s.Id == busiest.Id)
            .Join(dbContext.Simulations, s => s.SimulationId, s => s.Id, (_, simulation) => simulation.Name)
            .FirstOrDefaultAsync(ct);
        return new RunningSweep(busiest.Id, name, busiest.Count);
    }

    // Past the last run, the last recorded result and the sweep's own mark (Sweep.NextIndex): a run may have been deleted
    // since it was started, recorded or not, and its index must not start again.
    public async Task<int> NextIndexAsync(Guid sweepId, CancellationToken ct = default)
    {
        var run = await dbContext.Runs.AsNoTracking().Where(r => r.SweepId == sweepId).MaxAsync(r => r.SweepIndex, ct);
        var result = await dbContext.SweepResults.AsNoTracking().Where(x => x.SweepId == sweepId).MaxAsync(x => (int?)x.Index, ct);
        var mark = await dbContext.Sweeps.AsNoTracking().Where(x => x.Id == sweepId).Select(x => (int?)x.NextIndex).FirstOrDefaultAsync(ct);
        return Math.Max(Math.Max(run ?? -1, result ?? -1) + 1, mark ?? 0);
    }

    public async Task<IReadOnlyList<Run>> GetUnrecordedEndedChildrenAsync(Guid sweepId, int limit, CancellationToken ct = default) =>
        await dbContext.Runs.AsNoTracking()
            .Where(r => r.SweepId == sweepId && Ended.Contains(r.Status) &&
                        !dbContext.SweepResults.Any(x => x.SweepId == sweepId && x.Index == r.SweepIndex))
            .OrderBy(r => r.SweepIndex)
            .Take(limit)
            .ToListAsync(ct);

    public async Task<IReadOnlyList<SweepChild>> GetChildrenAsync(Guid sweepId, CancellationToken ct = default) =>
        await dbContext.Runs.AsNoTracking()
            .Where(r => r.SweepId == sweepId)
            .OrderBy(r => r.SweepIndex)
            .Select(r => new SweepChild(r.SweepIndex!.Value, r.Id, r.Status))
            .ToListAsync(ct);

    public async Task<IReadOnlyList<SweepResult>> GetResultsAsync(Guid sweepId, CancellationToken ct = default) =>
        await dbContext.SweepResults.AsNoTracking().Where(x => x.SweepId == sweepId).OrderBy(x => x.Index).ToListAsync(ct);

    public async Task AddAsync(Sweep sweep, CancellationToken ct = default) => await dbContext.Sweeps.AddAsync(sweep, ct);

    public async Task SaveChildAsync(Sweep sweep, Run run, CancellationToken ct = default)
    {
        if (run.SweepId != sweep.Id || run.SweepIndex is not { } index)
            throw new ArgumentException("The run must belong to this sweep.", nameof(run));

        // Both writes share a single SaveChanges transaction. The parent's xmin check rejects a cancel,
        // deletion or another scheduler's admission during reservation, rolling back the child insert too.
        var entry = dbContext.Entry(sweep);
        if (entry.State != EntityState.Unchanged || sweep.Status.IsTerminal() || !sweep.MarkStarted(index))
            throw new ConcurrencyConflictException("This sweep can no longer start that run.");
        sweep.MarkRunning();
        try
        {
            await dbContext.Runs.AddAsync(run, ct);
            await SaveChangesAsync(ct);
        }
        catch
        {
            // Never let a later lease release retry this insert after the reservation is given back.
            dbContext.Entry(run).State = EntityState.Detached;
            if (entry.State == EntityState.Modified)
                entry.State = EntityState.Detached;
            throw;
        }
    }

    public void AddResult(SweepResult result) => dbContext.SweepResults.Add(result);

    public async Task<bool> ReloadAsync(Sweep sweep, CancellationToken ct = default)
    {
        var entry = dbContext.Entry(sweep);
        if (entry.State == EntityState.Detached)
            return false;
        await entry.ReloadAsync(ct);
        return entry.State != EntityState.Detached;
    }

    public async Task<bool> DeleteAsync(Guid sweepId, CancellationToken ct = default)
    {
        await dbContext.SweepResults.Where(x => x.SweepId == sweepId).ExecuteDeleteAsync(ct);
        var deleted = await dbContext.Sweeps.Where(s => s.Id == sweepId).ExecuteDeleteAsync(ct);
        foreach (var entry in dbContext.ChangeTracker.Entries<Sweep>().Where(e => e.Entity.Id == sweepId).ToList())
            entry.State = EntityState.Detached;
        foreach (var entry in dbContext.ChangeTracker.Entries<SweepResult>().Where(e => e.Entity.SweepId == sweepId).ToList())
            entry.State = EntityState.Detached;
        return deleted > 0;
    }

    public Task SaveChangesAsync(CancellationToken ct = default) => EfConcurrency.SaveChangesAsync(dbContext, ct);
}
