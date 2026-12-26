using Chaox.Domain.Runs;

namespace Chaox.Domain.Simulations;

/// <summary>
/// Whoever has a secret link can read one thing without being a member of its workspace: a simulation's draft as it is saved
/// now, one of its runs, or one of its sweeps with that sweep's runs. Switching it off deletes it, so its address never works
/// again. A link of a class (<see cref="ClassId"/>) works only for those who can edit what the class was given.
/// </summary>
public sealed class SecretLink : IListed
{
    private SecretLink()
    {
    }

    public SecretLink(Guid simulationId, Guid? runId, Guid? sweepId, DateTime now)
    {
        Id = Guid.NewGuid();
        SimulationId = simulationId;
        RunId = runId;
        SweepId = sweepId;
        CreatedAtUtc = now;
    }

    /// <summary>What lets a class open the draft of a copy that someone took.</summary>
    public static SecretLink OfClass(Guid classId, Guid copyId, DateTime now) => new(copyId, null, null, now) { ClassId = classId };

    public Guid Id { get; private set; }
    public Guid SimulationId { get; private set; }

    /// <summary>The <see cref="SimulationClass"/> that this copy belongs to, until the link is switched off.</summary>
    public Guid? ClassId { get; private set; }

    /// <summary>The run it opens. A link with neither a run nor a sweep opens the draft.</summary>
    public Guid? RunId { get; private set; }

    /// <summary>The sweep it opens.</summary>
    public Guid? SweepId { get; private set; }

    public DateTime CreatedAtUtc { get; private set; }

    public bool OpensDraftOf(Simulation simulation) => SimulationId == simulation.Id && RunId is null && SweepId is null;

    public bool OpensRun(Run run) => RunId == run.Id || SweepId is { } sweep && sweep == run.SweepId;

    public bool OpensSweep(Guid sweepId) => SweepId == sweepId;
}

/// <summary>A link with what tells its run or sweep from others.</summary>
/// <param name="Name">The run's name, when someone gave it one.</param>
/// <param name="StartedAtUtc">When the run or sweep was created; null for the draft.</param>
/// <param name="Runs">How many runs the sweep has.</param>
/// <param name="Class">The name of the class that the link belongs to.</param>
public sealed record SecretLinkItem(SecretLink Link, string? Name = null, DateTime? StartedAtUtc = null, int? Runs = null, string? Class = null);

public interface ISecretLinkRepository
{
    Task<SecretLink?> FindAsync(Guid id, CancellationToken cancellationToken = default);

    /// <summary>The simulation's links, newest first.</summary>
    Task<IReadOnlyList<SecretLinkItem>> ListAsync(Guid simulationId, CancellationToken cancellationToken = default);

    Task AddAsync(SecretLink link, CancellationToken cancellationToken = default);

    /// <summary>Deletes the link, unless someone else just did.</summary>
    Task DeleteAsync(SecretLink link, CancellationToken cancellationToken = default);
}
