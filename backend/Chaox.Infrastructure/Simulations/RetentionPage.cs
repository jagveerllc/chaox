using Chaox.Domain.Runs;

namespace Chaox.Infrastructure.Simulations;

/// <summary>
/// Continue past blocked deletions. Freeze the cutoff for each scan so even a steady stream of new
/// expirations cannot prevent retries. A service restart begins at the oldest eligible record.
/// </summary>
internal sealed record RetentionPage(IReadOnlyList<RetentionKey> Items, RetentionPage.Cursor? Next)
{
    internal sealed record Cursor(DateTime BeforeUtc, RetentionKey Last);

    public static async Task<RetentionPage> ReadAsync(
        Func<DateTime, int, RetentionKey?, CancellationToken, Task<IReadOnlyList<RetentionKey>>> read,
        Cursor? cursor, DateTime nowUtc, int limit, CancellationToken ct, bool firstBatch = true)
    {
        var before = cursor?.BeforeUtc ?? nowUtc;
        var items = await read(before, limit, cursor?.Last, ct);
        if (firstBatch && cursor is not null && items.Count == 0)
        {
            // The previous pass ended on an exact page boundary. Start a fresh scan this interval.
            before = nowUtc;
            items = await read(before, limit, null, ct);
        }
        return new RetentionPage(items, items.Count == limit ? new Cursor(before, items[^1]) : null);
    }
}
