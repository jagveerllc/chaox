using System;
using Chaox.Domain.Runs;
using Jagveer.Platform.Contracts;

namespace Chaox.Domain.Simulations;

/// <summary>A simulation in the Deleted list.</summary>
public sealed record DeletedSimulation(Guid Id, string Name, DateTime EraseAtUtc);

/// <remarks>Leaves out deleted simulations (<see cref="Simulation.EraseAtUtc"/>), except where it says otherwise.</remarks>
public interface ISimulationRepository
{
    Task AddAsync(Simulation simulation, CancellationToken cancellationToken = default);

    /// <summary>The simulation with its versions, but not their code (<see cref="LoadCodeAsync"/>).</summary>
    Task<Simulation?> GetByIdAsync(Guid id, CancellationToken cancellationToken = default);

    /// <summary>Reads the code of a version that <see cref="GetByIdAsync"/> returned, unless it has it already.</summary>
    Task LoadCodeAsync(SimulationVersion version, CancellationToken cancellationToken = default);

    /// <summary>The simulation without its versions (read-only): for access checks and its own fields, such as its thumbnail.</summary>
    Task<Simulation?> GetWithoutVersionsAsync(Guid id, CancellationToken cancellationToken = default);

    /// <summary>A deleted simulation that can still be restored, without its versions (read-only).</summary>
    Task<Simulation?> GetDeletedAsync(Guid id, DateTime nowUtc, CancellationToken cancellationToken = default);

    /// <summary>The workspace's deleted simulations that can still be restored, the last deleted first.</summary>
    Task<ListPage<DeletedSimulation>> ListDeletedAsync(
        Guid workspaceId, DateTime nowUtc, string? cursor, int? limit, CancellationToken cancellationToken = default);

    /// <summary>Deleted simulations that are to be erased before <paramref name="beforeUtc"/>, oldest first.</summary>
    Task<IReadOnlyList<RetentionKey>> GetExpiredAsync(
        DateTime beforeUtc, int limit, RetentionKey? after, CancellationToken cancellationToken = default);

    /// <summary>
    /// Erases the simulation, deleted or not, with its versions, and what goes with it (<paramref name="alsoErase"/>: its
    /// stored objects) before that commits. Throws <see cref="ForeignKeyConstraintException"/>, erasing nothing, while a
    /// run or sweep still belongs to it; when <paramref name="alsoErase"/> fails, the simulation stays too.
    /// </summary>
    Task EraseAsync(Simulation simulation, Func<Task> alsoErase, CancellationToken cancellationToken = default);

    /// <summary>
    /// The public gallery: the simulations that are open to the user (<see cref="IsOpenToAsync"/>) and match the filter, in
    /// <paramref name="sort"/>'s order (newest first by default).
    /// </summary>
    Task<ListPage<SimulationListItem>> ListPublicAsync(
        Guid? userId, string? cursor, int? limit, GalleryFilter? filter = null, GallerySort sort = GallerySort.Newest,
        CancellationToken cancellationToken = default);

    /// <summary>The simulations that are open to everyone, with when what they show last changed, the latest first.</summary>
    Task<IReadOnlyList<(Guid Id, DateTime UpdatedAtUtc)>> ListPublicPagesAsync(int limit, CancellationToken cancellationToken = default);

    /// <summary>The workspace's simulations that match the filter, in <paramref name="sort"/>'s order.</summary>
    Task<ListPage<SimulationListItem>> ListByWorkspaceAsync(
        Guid workspaceId, string? cursor, int? limit, GalleryFilter? filter = null, GallerySort sort = GallerySort.Newest,
        CancellationToken cancellationToken = default);

    /// <summary>How many simulations were forked from this one, private ones included.</summary>
    Task<int> CountForksAsync(Guid simulationId, CancellationToken cancellationToken = default);

    /// <summary>
    /// Makes every public simulation of the workspace private and deletes its secret links and classes, because the workspace is
    /// deleted: nobody reads a deleted workspace's private simulations, so this hides them from everyone. Returns how many
    /// simulations it changed.
    /// </summary>
    Task<int> MakePrivateInWorkspaceAsync(Guid workspaceId, CancellationToken cancellationToken = default);

    /// <summary>
    /// Simulations whose name or description contains every word of <paramref name="query"/> (case-insensitive; all of
    /// them when it is empty) and that match <paramref name="filter"/> as the gallery's does (by the version lists show),
    /// most recently updated first: a workspace's, or with <paramref name="workspaceId"/> null those that are open to
    /// <paramref name="userId"/>.
    /// </summary>
    Task<IReadOnlyList<SimulationSearchItem>> SearchAsync(
        Guid? workspaceId, Guid? userId, string? query, int limit, GalleryFilter? filter = null, CancellationToken cancellationToken = default);

    Task<int> CountByWorkspaceAsync(Guid workspaceId, CancellationToken cancellationToken = default);

    /// <summary>
    /// Runs <paramref name="action"/> in a transaction that holds a per-workspace lock, so a count-then-insert that a
    /// limit guards (<c>simulations</c>, <c>concurrent_cloud_runs</c>) can't be overtaken by a concurrent one in the
    /// same workspace. Saves made by <paramref name="action"/> through this repository or the run repository commit
    /// with it.
    /// </summary>
    Task<T> ExecuteLockedAsync<T>(Guid workspaceId, Func<Task<T>> action, CancellationToken cancellationToken = default);

    /// <summary>
    /// Runs <paramref name="action"/> on a freshly read copy of the simulation, with the current version's code, while holding
    /// its data lock, which every change to its code and data files (C16) takes: saves, uploads, deletes, publishing a version
    /// (which copies them) and deleting the simulation. Setting its thumbnail takes it too, so a thumbnail never lands after
    /// the simulation's delete. Under the lock, every data file a version lists has its object in storage, so an action may
    /// skip an upload whose bytes another version already has, and may delete an object once no version lists it; both
    /// happen inside the lock, after the change is saved. Anything this context tracked before is forgotten first.
    /// </summary>
    /// <param name="evenDeleted">Also on a deleted simulation: for the Deleted list, and what background work cleans up.</param>
    /// <exception cref="RuleException">404: The simulation was deleted meanwhile, or erased.</exception>
    Task<T> ExecuteDataLockedAsync<T>(
        Guid simulationId, Func<Simulation, Task<T>> action, CancellationToken cancellationToken = default, bool evenDeleted = false);

    /// <summary>What a visitor may know of it, only if the requested version (or any version when omitted) is open to them.</summary>
    Task<SimulationListItem?> GetPublicSummaryAsync(Guid id, int? versionNumber, CancellationToken cancellationToken = default);

    /// <summary>
    /// Whether the user (null: a visitor) can open the simulation without being in its workspace: it is public and has a
    /// published version, no moderator hid it, and they see its maker.
    /// </summary>
    Task<bool> IsOpenToAsync(Guid id, Guid? userId, CancellationToken cancellationToken = default);

    Task SaveChangesAsync(CancellationToken cancellationToken = default);
}

