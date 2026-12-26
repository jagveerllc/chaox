using Chaox.Domain;
using Chaox.Domain.Simulations;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Runtime.Profiles;

namespace Chaox.Application.Classes;

/// <param name="VersionNumber">Which version everyone gets.</param>
/// <param name="Copies">How many copies are in it now.</param>
public sealed record ClassItem(SimulationClass Class, int VersionNumber, int Copies);

/// <summary>A copy that someone took, for those behind the class.</summary>
/// <param name="Link">The class's link to its draft.</param>
/// <param name="SavedAtUtc">When its code or files were last saved.</param>
public sealed record ClassCopy(SecretLink Link, ProfileSummary Student, DateTime SavedAtUtc);

public interface IClassRepository
{
    /// <summary>Read the current class and serialize admission across personal workspace transactions.</summary>
    Task<SimulationClass?> LockAsync(Guid id, CancellationToken cancellationToken);

    Task<SimulationClass?> FindAsync(Guid id, CancellationToken cancellationToken = default);

    /// <summary>The simulation's classes, newest first.</summary>
    Task<IReadOnlyList<ClassItem>> ListAsync(Guid simulationId, CancellationToken cancellationToken = default);

    Task AddAsync(SimulationClass of, CancellationToken cancellationToken = default);

    Task SaveChangesAsync(CancellationToken cancellationToken = default);

    /// <summary>Deletes the class, unless someone else just did. Nobody opens a copy through it any more.</summary>
    Task DeleteAsync(SimulationClass of, CancellationToken cancellationToken = default);

    /// <summary>The person's copy that is in the class now. One in the Deleted list isn't.</summary>
    Task<Guid?> FindCopyAsync(Guid classId, Guid userId, CancellationToken cancellationToken = default);

    /// <summary>The class that this simulation is a copy of.</summary>
    Task<string?> FindNameByCopyAsync(Guid simulationId, CancellationToken cancellationToken = default);

    Task<int> CountCopiesAsync(Guid classId, CancellationToken cancellationToken = default);

    /// <summary>Saves the copy and puts it in the class, instead of any that the person deleted.</summary>
    Task AddCopyAsync(Guid classId, Simulation copy, DateTime now, CancellationToken cancellationToken = default);

    /// <summary>The copies in the class of the people whom the reader sees, the last one taken first.</summary>
    Task<ListPage<ClassCopy>> ListCopiesAsync(
        Guid classId, Guid readerId, string? cursor, int? limit, CancellationToken cancellationToken = default);
}
