using Chaox.Domain.Runs;
using Jagveer.Platform.Contracts;

namespace Chaox.Domain.Sweeps;

/// <summary>A sweep the scheduler still has work for, as it lists them.</summary>
public sealed record SweepWork(
    Guid Id, Guid WorkspaceId, Guid CreatedByUserId, SweepStatus Status, DateTime CreatedAtUtc, int NextIndex, int Total)
{
    /// <summary>It goes on starting runs.</summary>
    public bool HasRunsToStart => !Status.IsTerminal() && NextIndex < Total;
}

/// <summary>A run of a sweep: its place in the sweep and how it is now.</summary>
public sealed record SweepChild(int Index, Guid RunId, RunStatus Status);

/// <summary>A sweep with runs going: how many, and the name of the simulation it sweeps (null for a scratch sweep).</summary>
public sealed record RunningSweep(Guid Id, string? SimulationName, int Active);

public interface ISweepRepository
{
    /// <summary>A sweep people may see, tracked for changes: not one that was deleted or is past its retention.</summary>
    Task<Sweep?> FindAsync(Guid id, CancellationToken ct = default);

    /// <summary>A sweep, tracked for changes, also while it is being erased (for the scheduler and the deletion).</summary>
    Task<Sweep?> GetByIdAsync(Guid id, CancellationToken ct = default);

    /// <summary>Whether a retained sweep still references this simulation's content-addressed object.</summary>
    Task<bool> ReferencesDataObjectAsync(Guid simulationId, string sha256, Guid? excludingSweep, CancellationToken ct = default);

    /// <summary>A simulation's sweeps, newest first (untracked); with <paramref name="savedCodeOnly"/>, only sweeps of saved code.</summary>
    Task<ListPage<Sweep>> ListBySimulationAsync(Guid simulationId, string? cursor, int? limit, bool savedCodeOnly, CancellationToken ct = default);

    /// <summary>A workspace's sweeps, newest first (untracked); with <paramref name="scratchOnly"/>, only its scratch sweeps.</summary>
    Task<ListPage<Sweep>> ListByWorkspaceAsync(Guid workspaceId, bool scratchOnly, string? cursor, int? limit, CancellationToken ct = default);

    /// <summary>Every sweep of a simulation (untracked), for deleting it.</summary>
    Task<IReadOnlyList<Sweep>> GetAllBySimulationAsync(Guid simulationId, CancellationToken ct = default);

    /// <summary>The sweeps the scheduler still has work for (not <see cref="Sweep.ResultsComplete"/>), oldest first.</summary>
    Task<IReadOnlyList<SweepWork>> GetPendingAsync(CancellationToken ct = default);

    /// <summary>Ended sweeps past their <see cref="Sweep.ExpiresAtUtc"/>, oldest first, for the retention sweeper.</summary>
    Task<IReadOnlyList<RetentionKey>> GetExpiredAsync(
        DateTime beforeUtc, int limit, RetentionKey? after, CancellationToken ct = default);

    /// <summary>How many runs of each sweep haven't ended (sweeps without any are left out).</summary>
    Task<IReadOnlyDictionary<Guid, int>> CountActiveChildrenAsync(IReadOnlyCollection<Guid> sweepIds, CancellationToken ct = default);

    /// <summary>The workspace's sweep with the most runs going; null when no sweep has any.</summary>
    Task<RunningSweep?> GetBusiestInWorkspaceAsync(Guid workspaceId, CancellationToken ct = default);

    /// <summary>The index of the next run to create: one past the highest a run of the sweep has, else 0.</summary>
    Task<int> NextIndexAsync(Guid sweepId, CancellationToken ct = default);

    /// <summary>Runs of the sweep that ended and whose end isn't recorded yet, by index (untracked), at most <paramref name="limit"/>.</summary>
    Task<IReadOnlyList<Run>> GetUnrecordedEndedChildrenAsync(Guid sweepId, int limit, CancellationToken ct = default);

    /// <summary>Every run of the sweep that still exists, by index.</summary>
    Task<IReadOnlyList<SweepChild>> GetChildrenAsync(Guid sweepId, CancellationToken ct = default);

    /// <summary>Every recorded end of the sweep's runs, by index (untracked).</summary>
    Task<IReadOnlyList<SweepResult>> GetResultsAsync(Guid sweepId, CancellationToken ct = default);

    Task AddAsync(Sweep sweep, CancellationToken ct = default);

    /// <summary>
    /// Saves a new child and advances its tracked parent's admission mark atomically. An ended, deleted or
    /// concurrently changed sweep refuses the insert, so the caller can release its usage reservation.
    /// </summary>
    Task SaveChildAsync(Sweep sweep, Run run, CancellationToken ct = default);

    /// <summary>Adds a recorded end; saved with <see cref="SaveChangesAsync"/>.</summary>
    void AddResult(SweepResult result);

    /// <summary>Reads the sweep's current state again. False when it no longer exists.</summary>
    Task<bool> ReloadAsync(Sweep sweep, CancellationToken ct = default);

    /// <summary>Deletes the sweep's record and its recorded results at once (its runs are deleted separately).</summary>
    Task<bool> DeleteAsync(Guid sweepId, CancellationToken ct = default);

    /// <summary>
    /// Saves changes. Sweeps carry a row version: one changed by someone else since it was read is reloaded and the save
    /// throws <see cref="ConcurrencyConflictException"/> (results added in the save are dropped), so the caller decides
    /// again; a result recorded twice throws <see cref="UniqueConstraintException"/>.
    /// </summary>
    Task SaveChangesAsync(CancellationToken ct = default);
}
