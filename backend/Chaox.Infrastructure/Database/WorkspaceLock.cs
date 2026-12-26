using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Database;

/// <summary>
/// Serialises count-then-insert limit checks per workspace: a transaction holding
/// <c>pg_advisory_xact_lock(class, hash(workspace))</c>, released when it commits or rolls back.
/// </summary>
internal static class WorkspaceLock
{
    // pg_advisory_xact_lock(int, int): this class id plus a hash of the workspace id.
    private const int LockClassId = 0x4357_0001;

    public static async Task<T> ExecuteAsync<T>(DbContext db, Guid workspaceId, Func<Task<T>> action, CancellationToken cancellationToken)
    {
        if (db.Database.CurrentTransaction is not null)
            return await action();

        await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
        await AcquireAsync(db, workspaceId, cancellationToken);
        var result = await action();
        await transaction.CommitAsync(cancellationToken);
        return result;
    }

    /// <summary>Within a caller-owned transaction, take the same lock as a membership change.</summary>
    internal static Task AcquireAsync(DbContext db, Guid workspaceId, CancellationToken cancellationToken) =>
        db.Database.ExecuteSqlAsync($"SELECT pg_advisory_xact_lock({LockClassId}, {Key(workspaceId)})", cancellationToken);

    /// <summary>What an advisory lock is taken on: a hash that is the same in every process.</summary>
    internal static int Key(Guid id)
    {
        var bytes = id.ToByteArray();
        return BitConverter.ToInt32(bytes, 0) ^ BitConverter.ToInt32(bytes, 4) ^ BitConverter.ToInt32(bytes, 8) ^ BitConverter.ToInt32(bytes, 12);
    }
}
