using Chaox.Application.DataFiles;
using Chaox.Application.Runs;
using Chaox.Domain.Simulations;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Simulations;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Chaox.Infrastructure.Runs;

/// <summary>
/// The terminal save makes the hashes eligible for release. Clear them only after object cleanup.
/// An independent scope avoids detaching a caller's tracked run when acquiring the data lock.
/// </summary>
public sealed class RunInputRelease(IServiceScopeFactory factory, ILogger<RunInputRelease> logger) : IRunInputRelease
{
    public async Task<bool> ReleaseAsync(Guid runId, CancellationToken ct)
    {
        await using var scope = factory.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<ChaoxDbContext>();
        try
        {
            var simulationId = await db.Runs.Where(r => r.Id == runId && r.InputHashes.Length > 0)
                .Select(r => r.SimulationId).SingleOrDefaultAsync(ct);
            if (simulationId is not { } id) return true;
            var repository = scope.ServiceProvider.GetRequiredService<ISimulationRepository>();
            return await repository.ExecuteDataLockedAsync(id, async simulation =>
            {
                var run = await db.Runs.SingleOrDefaultAsync(r => r.Id == runId, ct);
                if (run is null || run.InputHashes.Length == 0) return true;
                if (run.CompletedAtUtc is null) return false;
                var objects = scope.ServiceProvider.GetRequiredService<DataFileObjects>();
                await objects.ReleaseInputsAsync(simulation, null, run.InputHashes, ct);
                run.ReleaseInputs();
                await db.SaveChangesAsync(ct);
                return true;
            }, ct, evenDeleted: true);
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            logger.LogWarning(ex, "Input cleanup for run {RunId} will be retried", runId);
            return false;
        }
    }

    public async Task RetryAsync(CancellationToken ct)
    {
        await using var scope = factory.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<ChaoxDbContext>();
        // Bound the query, and move past failures so one broken object cannot block later runs.
        DateTime? after = null;
        Guid lastId = default;
        while (true)
        {
            var pending = db.Runs.Where(r => r.CompletedAtUtc != null && r.InputHashes.Length > 0);
            if (after.HasValue)
                pending = pending.Where(r => r.CompletedAtUtc > after ||
                    r.CompletedAtUtc == after && r.Id.CompareTo(lastId) > 0);
            var batch = await pending.OrderBy(r => r.CompletedAtUtc).ThenBy(r => r.Id)
                .Select(r => new { r.Id, r.CompletedAtUtc }).Take(100).ToListAsync(ct);
            foreach (var run in batch) await ReleaseAsync(run.Id, ct);
            if (batch.Count < 100) return;
            after = batch[^1].CompletedAtUtc;
            lastId = batch[^1].Id;
        }
    }
}
