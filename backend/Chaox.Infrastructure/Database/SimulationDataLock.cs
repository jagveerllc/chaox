using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Database;

/// <summary>
/// Serialises the changes to one simulation's data files (C16): <c>pg_advisory_lock(class, hash(simulation))</c> on a
/// connection held open for the whole action, so the lock covers what the action does after it saved (deleting an
/// object no version lists any more), and is released at the end. A session lock rather than a transaction's: storage
/// is changed after the commit, and a failed unlock still ends with the connection (Npgsql resets a pooled connection,
/// <c>DISCARD ALL</c>, which releases its advisory locks). Waiters queue in this process first, so they hold no
/// connection while they wait.
/// </summary>
internal static class SimulationDataLock
{
    // pg_advisory_lock(int, int): this class id plus a hash of the simulation id (WorkspaceLock uses 0x4357_0001).
    private const int LockClassId = 0x4357_0002;

    /// <summary>
    /// Waiters queue here, in this process, before they take a database connection: many uploads to one simulation at
    /// once wait without holding the pool's connections. Striped, so there is nothing to clean up; simulations that share
    /// a stripe only wait for each other on this replica.
    /// </summary>
    private static readonly SemaphoreSlim[] Stripes = Enumerable.Range(0, 64).Select(_ => new SemaphoreSlim(1, 1)).ToArray();

    public static async Task<T> ExecuteAsync<T>(DbContext db, Guid simulationId, Func<Task<T>> action, CancellationToken cancellationToken)
    {
        var key = WorkspaceLock.Key(simulationId);
        var stripe = Stripes[(uint)key % (uint)Stripes.Length];
        await stripe.WaitAsync(cancellationToken);
        try
        {
            return await LockedAsync(db, key, action, cancellationToken);
        }
        finally
        {
            stripe.Release();
        }
    }

    private static async Task<T> LockedAsync<T>(DbContext db, int key, Func<Task<T>> action, CancellationToken cancellationToken)
    {
        if (db.Database.CurrentTransaction is not null)
            throw new InvalidOperationException("The data lock can't be taken inside a transaction: storage changes follow the commit.");

        await db.Database.OpenConnectionAsync(cancellationToken);
        try
        {
            await db.Database.ExecuteSqlAsync($"SELECT pg_advisory_lock({LockClassId}, {key})", cancellationToken);
            try
            {
                return await action();
            }
            finally
            {
                try
                {
                    await db.Database.ExecuteSqlAsync($"SELECT pg_advisory_unlock({LockClassId}, {key})", CancellationToken.None);
                }
                catch (Exception)
                {
                    // The connection is broken (its session, and the lock, end with it) or is reset when it goes back to
                    // the pool; either way the lock is released, and the action's own outcome is what the caller sees.
                }
            }
        }
        finally
        {
            await db.Database.CloseConnectionAsync();
        }
    }
}
