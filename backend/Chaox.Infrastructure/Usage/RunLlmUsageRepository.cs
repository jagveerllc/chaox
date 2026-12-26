using Chaox.Domain;
using Chaox.Domain.Usage;
using Chaox.Infrastructure.Database;
using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Usage;

public sealed class RunLlmUsageRepository(ChaoxDbContext dbContext) : IRunLlmUsageRepository
{
    public Task<RunLlmUsage?> GetAsync(Guid runId, CancellationToken ct = default) =>
        dbContext.RunLlmUsages.FirstOrDefaultAsync(u => u.RunId == runId, ct);

    public async Task<IReadOnlyDictionary<Guid, RunLlmUsage>> GetByRunIdsAsync(IReadOnlyCollection<Guid> runIds, CancellationToken ct = default)
    {
        if (runIds.Count == 0)
            return new Dictionary<Guid, RunLlmUsage>();
        var ids = runIds.ToList();
        return await dbContext.RunLlmUsages
            .AsNoTracking()
            .Where(u => ids.Contains(u.RunId))
            .ToDictionaryAsync(u => u.RunId, ct);
    }

    public async Task<bool> TryAddAsync(RunLlmUsage usage, CancellationToken ct = default)
    {
        dbContext.RunLlmUsages.Add(usage);
        try
        {
            await EfConcurrency.SaveChangesAsync(dbContext, ct);
            return true;
        }
        catch (UniqueConstraintException)
        {
            return false;
        }
    }

    public Task SaveChangesAsync(CancellationToken ct = default) => EfConcurrency.SaveChangesAsync(dbContext, ct);

    public async Task<bool> ReloadAsync(RunLlmUsage usage, CancellationToken ct = default)
    {
        var entry = dbContext.Entry(usage);
        if (entry.State == EntityState.Detached)
            return false;
        await entry.ReloadAsync(ct);
        return entry.State != EntityState.Detached;
    }

    public async Task<bool> DeleteSettledAsync(Guid runId, CancellationToken ct = default)
    {
        var deleted = await dbContext.RunLlmUsages.Where(u => u.RunId == runId && u.SettledAtUtc != null).ExecuteDeleteAsync(ct);
        foreach (var entry in dbContext.ChangeTracker.Entries<RunLlmUsage>().Where(e => e.Entity.RunId == runId).ToList())
            entry.State = EntityState.Detached;
        return deleted > 0;
    }

    public async Task<bool> TryDeleteAsync(RunLlmUsage usage, CancellationToken ct = default)
    {
        dbContext.RunLlmUsages.Remove(usage);
        try
        {
            await EfConcurrency.SaveChangesAsync(dbContext, ct);
            return true;
        }
        catch (ConcurrencyConflictException)
        {
            return false;
        }
    }

    public async Task<IReadOnlyList<Guid>> GetOpenWithReservationsRenewedBeforeAsync(DateTime renewedBeforeUtc, CancellationToken ct = default) =>
        await dbContext.RunLlmUsages
            .AsNoTracking()
            .Where(u => u.ClosedAtUtc == null && u.ReservationExtendRefusedAtUtc == null && u.ReservationRenewedAtUtc < renewedBeforeUtc)
            .OrderBy(u => u.ReservationRenewedAtUtc)
            .Select(u => u.RunId)
            .ToListAsync(ct);
}
