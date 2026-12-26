using Chaox.Domain;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Runtime.Database;

namespace Chaox.Infrastructure.Database;

public static class ListPages
{
    /// <summary>One page of items, newest first.</summary>
    public static Task<ListPage<T>> NewestFirstAsync<T>(this IQueryable<T> items, string? cursor, int? limit, CancellationToken ct)
        where T : class, IListed =>
        Newest<T>.Order.PageAsync(items, cursor, limit, ct);

    private static class Newest<T> where T : class, IListed
    {
        public static readonly ListOrder<T> Order = ListOrder<T>.ByDescending(i => i.CreatedAtUtc).ThenByDescending(i => i.Id);
    }
}
