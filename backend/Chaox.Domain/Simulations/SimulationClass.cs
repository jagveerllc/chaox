namespace Chaox.Domain.Simulations;

/// <summary>
/// Hands one saved version of a simulation out to a class. Whoever has the class's address takes a copy of their own, and those who
/// can edit the simulation open these copies: each through a <see cref="SecretLink"/> of the class, which goes with the class.
/// </summary>
public sealed class SimulationClass
{
    public const int MaxNameLength = 100;
    public const int MaxCopies = 500;
    public const int MaxOfSimulation = 50;

    private SimulationClass()
    {
    }

    public SimulationClass(Guid simulationId, Guid versionId, Guid createdByUserId, string name, DateTime now)
    {
        Id = Guid.NewGuid();
        SimulationId = simulationId;
        VersionId = versionId;
        CreatedByUserId = createdByUserId;
        Name = name.Trim();
        CreatedAtUtc = now;
    }

    public Guid Id { get; private set; }
    public Guid SimulationId { get; private set; }

    /// <summary>The locked version that everyone gets.</summary>
    public Guid VersionId { get; private set; }

    /// <summary>Who hears about comments on the copies.</summary>
    public Guid CreatedByUserId { get; private set; }

    public string Name { get; private set; } = string.Empty;
    public DateTime CreatedAtUtc { get; private set; }

    /// <summary>Since when nobody can take a copy any more.</summary>
    public DateTime? ClosedAtUtc { get; private set; }

    public void SetClosed(bool closed, DateTime now) => ClosedAtUtc = closed ? ClosedAtUtc ?? now : null;
}
