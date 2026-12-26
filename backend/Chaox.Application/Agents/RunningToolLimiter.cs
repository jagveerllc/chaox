using System.Threading.RateLimiting;

namespace Chaox.Application.Agents;

/// <summary>
/// How often one person may use the tools that run code or read a whole recording (<see cref="ChaoxTools.RunningTools"/>).
/// API keys, assistants and Chaox AI share it, so none of them can do more than the person could.
/// </summary>
public sealed class RunningToolLimiter : IDisposable
{
    private const int CallsPerMinute = 30;

    private readonly PartitionedRateLimiter<Guid> _people = PartitionedRateLimiter.Create<Guid, Guid>(person =>
        RateLimitPartition.GetFixedWindowLimiter(person, _ => new FixedWindowRateLimiterOptions
        {
            PermitLimit = CallsPerMinute,
            Window = TimeSpan.FromMinutes(1),
            QueueLimit = 0
        }));

    /// <summary>Counts one call. False, with when to try again, when the person has none left this minute.</summary>
    public bool TryAcquire(Guid userId, out TimeSpan retryAfter)
    {
        using var lease = _people.AttemptAcquire(userId);
        retryAfter = lease.TryGetMetadata(MetadataName.RetryAfter, out var after) ? after : TimeSpan.FromMinutes(1);
        return lease.IsAcquired;
    }

    public void Dispose() => _people.Dispose();
}
