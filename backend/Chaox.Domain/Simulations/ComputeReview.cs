namespace Chaox.Domain.Simulations;

/// <summary>Where a <see cref="ComputeReview"/> is. Stored lowercase ("pending", "dispatching", ...).</summary>
public enum ComputeReviewStatus
{
    /// <summary>Waiting for the person, until <see cref="ComputeReview.ExpiresAtUtc"/>.</summary>
    Pending,

    /// <summary>Approved and being submitted. Becomes <see cref="Approved"/> in the same save as its run or sweep.</summary>
    Dispatching,

    /// <summary>The run or sweep exists (<see cref="ComputeReview.ResultId"/>).</summary>
    Approved,

    Rejected,

    /// <summary>The submission failed or never reported back. Never retried.</summary>
    Failed
}

/// <summary>
/// An assistant's proposal of server compute (one run or a sweep), waiting for the person to approve it on the Chaox
/// site (docs/CONTRACTS.md C13). A short-lived, one-use snapshot: no access token, code, file contents or signed URL.
/// The random id is a locator, never an authorization credential. Statuses only move forward, and
/// <see cref="Status"/> is a concurrency token, so two approvals can't both spend it, on any replica.
/// </summary>
public sealed class ComputeReview
{
    /// <summary>How long a proposal waits for the person.</summary>
    public static readonly TimeSpan Lifetime = TimeSpan.FromMinutes(15);

    /// <summary>How long after its expiry a submission may still report back before it counts as failed.</summary>
    public static readonly TimeSpan DispatchTimeout = TimeSpan.FromMinutes(5);

    /// <summary>How long after its expiry a decided proposal is kept, so a refreshed page still shows it.</summary>
    public static readonly TimeSpan Retention = TimeSpan.FromDays(1);

    /// <summary>The largest <see cref="Parameters"/> a proposal may carry (characters).</summary>
    public const int MaxParametersLength = 64 * 1024;

    private ComputeReview()
    {
    }

    public ComputeReview(Guid userId, Guid workspaceId, Guid simulationId, int version, string revision,
        string connectionId, string clientId, bool sweep, int runCount, string parameters, DateTime now)
    {
        Id = Guid.NewGuid();
        UserId = userId;
        WorkspaceId = workspaceId;
        SimulationId = simulationId;
        Version = version;
        Revision = revision;
        ConnectionId = connectionId;
        ClientId = clientId;
        Sweep = sweep;
        RunCount = runCount;
        Parameters = parameters;
        ExpiresAtUtc = now + Lifetime;
        Status = ComputeReviewStatus.Pending;
    }

    public Guid Id { get; private set; }

    /// <summary>The person who may decide: the one the connection acts for.</summary>
    public Guid UserId { get; private set; }

    public Guid WorkspaceId { get; private set; }
    public Guid SimulationId { get; private set; }

    /// <summary>The version it runs.</summary>
    public int Version { get; private set; }

    /// <summary>The version's inputs (code and files) when it was proposed. Approval refuses any other.</summary>
    public string Revision { get; private set; } = string.Empty;

    public string ConnectionId { get; private set; } = string.Empty;
    public string ClientId { get; private set; } = string.Empty;

    /// <summary>A sweep; otherwise one run.</summary>
    public bool Sweep { get; private set; }

    /// <summary>JSON: <c>{settings, limitsPerRun, attachedFiles}</c>, what the person sees and approves.</summary>
    public string Parameters { get; private set; } = string.Empty;

    public int RunCount { get; private set; }
    public DateTime ExpiresAtUtc { get; private set; }
    public DateTime? DecidedAtUtc { get; private set; }
    public ComputeReviewStatus Status { get; private set; }

    /// <summary>The run or sweep an approval started.</summary>
    public Guid? ResultId { get; private set; }

    public bool IsExpired(DateTime now) => now >= ExpiresAtUtc;

    /// <summary>A submission that should have reported back by now. Only the cleanup sweep records it as failed.</summary>
    public bool DispatchTimedOut(DateTime now) =>
        Status == ComputeReviewStatus.Dispatching && now >= (DecidedAtUtc ?? ExpiresAtUtc) + DispatchTimeout;

    /// <summary>
    /// What the person sees: the stored status, except <c>expired</c> for a pending proposal past its time,
    /// <c>failed</c> for a submission that timed out, and <c>unknown</c> for an approval without a receipt (made
    /// before receipts were stored; never repeated).
    /// </summary>
    public string StatusAt(DateTime now) => Status switch
    {
        ComputeReviewStatus.Pending when IsExpired(now) => "expired",
        ComputeReviewStatus.Dispatching when DispatchTimedOut(now) => "failed",
        ComputeReviewStatus.Approved when ResultId == null => "unknown",
        _ => Wire(Status)
    };

    /// <summary>The person's decision: dispatching (approved, now submitting) or rejected.</summary>
    public void Decide(bool approve, DateTime now)
    {
        if (Status != ComputeReviewStatus.Pending || IsExpired(now))
            throw new InvalidOperationException("This proposal is no longer pending.");
        DecidedAtUtc = now;
        Status = approve ? ComputeReviewStatus.Dispatching : ComputeReviewStatus.Rejected;
    }

    /// <summary>The run or sweep exists: saved in the same transaction as it.</summary>
    public void RecordResult(Guid resultId)
    {
        if (Status != ComputeReviewStatus.Dispatching || ResultId != null)
            throw new InvalidOperationException("This approval is already resolved.");
        ResultId = resultId;
        Status = ComputeReviewStatus.Approved;
    }

    /// <summary>The submission failed. Returns false, changing nothing, when it isn't dispatching.</summary>
    public bool Fail()
    {
        if (Status != ComputeReviewStatus.Dispatching) return false;
        Status = ComputeReviewStatus.Failed;
        return true;
    }

    /// <summary>The stored (and wire) form of a status.</summary>
    public static string Wire(ComputeReviewStatus status) => status switch
    {
        ComputeReviewStatus.Pending => "pending",
        ComputeReviewStatus.Dispatching => "dispatching",
        ComputeReviewStatus.Approved => "approved",
        ComputeReviewStatus.Rejected => "rejected",
        ComputeReviewStatus.Failed => "failed",
        _ => throw new ArgumentOutOfRangeException(nameof(status))
    };

    public static ComputeReviewStatus ParseWire(string value) => value switch
    {
        "pending" => ComputeReviewStatus.Pending,
        "dispatching" => ComputeReviewStatus.Dispatching,
        "approved" => ComputeReviewStatus.Approved,
        "rejected" => ComputeReviewStatus.Rejected,
        "failed" => ComputeReviewStatus.Failed,
        _ => throw new ArgumentOutOfRangeException(nameof(value), value, "Unknown review status.")
    };
}

/// <summary>Proposals of server compute awaiting a person's approval (<see cref="ComputeReview"/>).</summary>
public interface IComputeReviewRepository
{
    /// <summary>Adds and saves a new proposal.</summary>
    Task AddAsync(ComputeReview review, CancellationToken ct);

    /// <summary>The person's own proposal, tracked; null when it doesn't exist or is someone else's.</summary>
    Task<ComputeReview?> GetForUserAsync(Guid id, Guid userId, CancellationToken ct);

    /// <summary>
    /// The proposal as committed, after a submission. Clears what this unit of work tracks: a failed command may have
    /// left changes that must never be saved with the review.
    /// </summary>
    Task<ComputeReview> GetCommittedAsync(Guid id, CancellationToken ct);

    /// <summary>
    /// Stages <see cref="ComputeReview.RecordResult"/> in the caller's unit of work, so the receipt commits in the same
    /// save as the run or sweep it names (Simulations context).
    /// </summary>
    Task StageResultAsync(Guid reviewId, Guid simulationId, Guid userId, Guid resultId, bool sweep, CancellationToken ct);

    /// <summary>Saves; a concurrent decision throws <see cref="ConcurrencyConflictException"/>.</summary>
    Task SaveChangesAsync(CancellationToken ct);

    /// <summary>Records as failed every submission that timed out, and deletes proposals past their retention.</summary>
    Task CleanUpAsync(DateTime now, CancellationToken ct);
}
