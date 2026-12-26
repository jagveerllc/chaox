using System.Collections.Concurrent;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Accounts;

namespace Chaox.Application.Tests.TestSupport;

/// <summary>What was asked of the meter, and the hold it gave.</summary>
public sealed record Held(string Id, string WorkspaceId, string AccountSub, string Meter, decimal Quantity, string Operation);

/// <summary>
/// The usage meter of both test projects: it holds whatever is asked, and keeps what it was asked. A test can refuse or
/// fail some of it.
/// </summary>
public sealed class FakeUsageMeter : IUsageMeter
{
    private readonly ConcurrentDictionary<string, Held> _holds = new();
    private int _granted;

    public ConcurrentQueue<Held> Reserved { get; } = new();

    /// <summary>The charges it took. One that is tried again is here twice; see <see cref="Charged"/>.</summary>
    public ConcurrentQueue<(Held Hold, decimal Quantity)> Committed { get; } = new();
    public ConcurrentQueue<Held> Released { get; } = new();
    public ConcurrentQueue<Held> Extended { get; } = new();

    /// <summary>Accounts can't be reached: nothing is held or extended.</summary>
    public bool Unavailable { get; set; }

    /// <summary>Answers a request for a hold with this error instead.</summary>
    public Func<Held, Exception?>? Refuse { get; set; }

    /// <summary>How many holds are given before the rest are refused with 402 <c>usage-limit</c>.</summary>
    public int Grants { get; set; } = int.MaxValue;

    /// <summary>Runs before each hold, with the token the meter was given.</summary>
    public Func<Held, CancellationToken, Task>? BeforeReserve { get; set; }

    /// <summary>The holds that Accounts won't keep any longer.</summary>
    public Func<Held, bool> Lapsed { get; set; } = _ => false;

    /// <summary>The charges that could be neither sent nor stored.</summary>
    public Func<Held, bool> LosesCharge { get; set; } = _ => false;

    /// <summary>Whether what was held for an operation was charged or given back.</summary>
    public bool Settled(string operation) =>
        Committed.Any(c => c.Hold.Operation == operation) || Released.Any(r => r.Operation == operation);

    /// <summary>What was charged on a meter: one quantity for each hold.</summary>
    public IReadOnlyList<decimal> Charged(string meter) =>
        [.. Committed.Where(c => c.Hold.Meter == meter).DistinctBy(c => c.Hold.Id).Select(c => c.Quantity)];

    public async Task<UsageHold> ReserveAsync(
        string workspaceId, string accountSub, string meter, decimal quantity, string operation, CancellationToken ct)
    {
        var held = new Held($"res-{Guid.NewGuid():N}", workspaceId, accountSub, meter, quantity, operation);
        if (BeforeReserve is { } before)
            await before(held, ct);
        if (Unavailable)
            throw new UsageUnavailableException();
        if (Refuse?.Invoke(held) is { } refused)
            throw refused;
        if (Interlocked.Increment(ref _granted) > Grants)
        {
            Interlocked.Decrement(ref _granted);
            throw new UsageLimitException("This workspace has used its server run time.");
        }
        _holds[held.Id] = held;
        Reserved.Enqueue(held);
        return new UsageHold(this, held.Id, DateTimeOffset.UtcNow.AddMinutes(15));
    }

    public Task<DateTimeOffset?> ExtendAsync(string holdId, int minutes, CancellationToken ct)
    {
        if (Unavailable)
            throw new UsageUnavailableException();
        var held = Find(holdId);
        Extended.Enqueue(held);
        return Task.FromResult<DateTimeOffset?>(Lapsed(held) ? null : DateTimeOffset.UtcNow.AddMinutes(minutes));
    }

    public async Task<bool> CommitAsync(string holdId, decimal quantity)
    {
        if (quantity <= 0)
        {
            await ReleaseAsync(holdId);
            return true;
        }
        var held = Find(holdId);
        if (LosesCharge(held))
            return false;
        Committed.Enqueue((held, quantity));
        return true;
    }

    public Task ReleaseAsync(string holdId)
    {
        Released.Enqueue(Find(holdId));
        return Task.CompletedTask;
    }

    /// <summary>A hold that a test wrote into the database itself has only its id.</summary>
    private Held Find(string id) => _holds.GetValueOrDefault(id) ?? new Held(id, "", "", "", 0, "");
}
