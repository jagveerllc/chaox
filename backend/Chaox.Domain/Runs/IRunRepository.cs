using Jagveer.Platform.Contracts;

namespace Chaox.Domain.Runs;

/// <summary>Stable ordering key for an expired run or sweep. Expiration is fixed at creation.</summary>
public sealed record RetentionKey(Guid Id, DateTime ExpiresAtUtc);

public interface IRunRepository
{
    /// <summary>A run, tracked for changes.</summary>
    Task<Run?> GetByIdAsync(Guid id, CancellationToken ct = default);

    /// <summary>
    /// A simulation's runs, newest first (untracked); with <paramref name="savedCodeOnly"/>, only verified server runs of publicly released inputs.
    /// Runs of sweeps are left out, unless <paramref name="sweepId"/> asks for one sweep's runs (only those then).
    /// <paramref name="filter"/> keeps only the runs it matches.
    /// </summary>
    Task<ListPage<Run>> ListBySimulationAsync(
        Guid simulationId, string? cursor, int? limit, bool savedCodeOnly = false, Guid? sweepId = null, RunListFilter? filter = null,
        CancellationToken ct = default);

    /// <summary>
    /// A workspace's runs, newest first (untracked): every run, or with <paramref name="scratchOnly"/> only its scratch
    /// runs (those without a simulation). Runs of sweeps are left out, unless <paramref name="sweepId"/> asks for one
    /// sweep's runs (only those then). <paramref name="filter"/> keeps only the runs it matches.
    /// </summary>
    Task<ListPage<Run>> ListByWorkspaceAsync(
        Guid workspaceId, bool scratchOnly, string? cursor, int? limit, Guid? sweepId = null, RunListFilter? filter = null,
        CancellationToken ct = default);

    /// <summary>Every run of a simulation (untracked), for deleting it.</summary>
    Task<IReadOnlyList<Run>> GetAllBySimulationAsync(Guid simulationId, CancellationToken ct = default);

    /// <summary>
    /// The ids of every server run that has not ended and was created before <paramref name="createdBefore"/>, oldest
    /// first, for the status poller (which reads each run when it gets to it).
    /// </summary>
    Task<IReadOnlyList<Guid>> GetActiveRunIdsAsync(DateTime createdBefore, CancellationToken ct = default);

    /// <summary>Server runs of the workspace that have not ended (they count towards <c>concurrent_cloud_runs</c>).</summary>
    Task<int> CountActiveInWorkspaceAsync(Guid workspaceId, CancellationToken ct = default);

    /// <summary>The ids of every run that ended before <paramref name="endedBeforeUtc"/> and whose usage is not settled yet, oldest first.</summary>
    Task<IReadOnlyList<Guid>> GetUnsettledEndedRunIdsAsync(DateTime endedBeforeUtc, CancellationToken ct = default);

    /// <summary>
    /// The ids of every run that has not ended and holds a usage reservation last made or extended before
    /// <paramref name="renewedBeforeUtc"/>, least recently renewed first.
    /// </summary>
    Task<IReadOnlyList<Guid>> GetActiveRunIdsWithReservationsRenewedBeforeAsync(DateTime renewedBeforeUtc, CancellationToken ct = default);

    /// <summary>
    /// Runs past their <see cref="Run.ExpiresAtUtc"/> that have ended and whose usage is settled, oldest first
    /// (untracked), for the retention sweeper.
    /// </summary>
    Task<IReadOnlyList<RetentionKey>> GetExpiredRunsAsync(
        DateTime beforeUtc, int limit, RetentionKey? after, CancellationToken ct = default);

    Task AddAsync(Run run, CancellationToken ct = default);

    /// <summary>
    /// True when the run has been saved, so other requests (a cancel, callbacks, the status poller) can change it.
    /// False again once a save found the run deleted (see <see cref="SaveChangesAsync"/>).
    /// </summary>
    bool IsSaved(Run run);

    /// <summary>Whether the run's record still exists (read from the database, not from what is tracked).</summary>
    Task<bool> ExistsAsync(Guid id, CancellationToken ct = default);

    /// <summary>Reads the run's current state from the database again (it may have been changed by another request).</summary>
    /// <returns>False when the run no longer exists.</returns>
    Task<bool> ReloadAsync(Run run, CancellationToken ct = default);

    /// <summary>
    /// Deletes one run's record at once, whatever its state is by now (not through <see cref="SaveChangesAsync"/>).
    /// </summary>
    Task<bool> DeleteAsync(Guid runId, CancellationToken ct = default);

    /// <summary>
    /// Saves changes. Runs carry a row version: a run that someone else changed since it was read is not overwritten.
    /// The save then throws <see cref="ConcurrencyConflictException"/>, after reloading the run, so the caller can
    /// decide again from its current state (<c>RunTransitions</c> does). A run that was deleted meanwhile cannot be
    /// reloaded: it is no longer tracked, and <see cref="IsSaved"/> is false for it.
    /// </summary>
    Task SaveChangesAsync(CancellationToken ct = default);
}

/// <summary>
/// What a run list keeps; each part that is set narrows it (an empty or null one keeps everything): runs whose status
/// is one of <see cref="Statuses"/>, whose kind is one of <see cref="Kinds"/>, started from one of
/// <see cref="Origins"/>, and whose name or note contains <see cref="Search"/>, case ignored.
/// </summary>
public sealed record RunListFilter(
    IReadOnlyCollection<RunStatus>? Statuses = null,
    IReadOnlyCollection<RunKind>? Kinds = null,
    IReadOnlyCollection<RunOrigin>? Origins = null,
    string? Search = null)
{
    /// <summary>The longest search text a list takes.</summary>
    public const int MaxSearchLength = Run.MaxNameLength;

    /// <summary>True when the filter keeps every run.</summary>
    public bool IsEmpty =>
        Statuses is not { Count: > 0 } && Kinds is not { Count: > 0 } && Origins is not { Count: > 0 } && string.IsNullOrWhiteSpace(Search);
}
