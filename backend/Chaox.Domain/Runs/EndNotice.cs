namespace Chaox.Domain.Runs;

/// <summary>Someone asked for an email when a server run or a sweep ends. Deleted once it is sent, or no longer theirs to get.</summary>
public sealed class EndNotice
{
    private EndNotice()
    {
    }

    private EndNotice(Guid userId, Guid? runId, Guid? sweepId)
    {
        Id = Guid.NewGuid();
        UserId = userId;
        RunId = runId;
        SweepId = sweepId;
    }

    public static EndNotice OfRun(Guid userId, Guid runId) => new(userId, runId, null);

    public static EndNotice OfSweep(Guid userId, Guid sweepId) => new(userId, null, sweepId);

    public Guid Id { get; private set; }
    public Guid UserId { get; private set; }

    /// <summary>The run, unless it is about a sweep.</summary>
    public Guid? RunId { get; private set; }

    public Guid? SweepId { get; private set; }
}

public interface IEndNoticeRepository
{
    Task<IReadOnlyList<EndNotice>> ListAsync(Guid userId, CancellationToken cancellationToken = default);

    /// <summary>Those whose run has ended, or whose sweep has with all its runs.</summary>
    Task<IReadOnlyList<EndNotice>> GetDueAsync(int limit, CancellationToken cancellationToken = default);

    /// <summary>Adds it, unless the person has one already.</summary>
    Task AddAsync(EndNotice notice, CancellationToken cancellationToken = default);

    /// <summary>Removes the person's notice of this run or sweep, if there is one.</summary>
    Task RemoveAsync(Guid userId, Guid? runId, Guid? sweepId, CancellationToken cancellationToken = default);
}
