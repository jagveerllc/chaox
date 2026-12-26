using Chaox.Application.Storage;
using Chaox.Infrastructure.Database;
using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Storage;

public sealed class StorageUse(ChaoxDbContext dbContext) : IStorageUse
{
    public async Task<long> BytesAsync(Guid workspaceId, CancellationToken cancellationToken)
    {
        var listed = dbContext.Simulations.IgnoreQueryFilters().Where(s => s.WorkspaceId == workspaceId)
            .Join(dbContext.Set<Domain.Simulations.SimulationVersion>().IgnoreQueryFilters(), s => s.Id, v => v.SimulationId, (_, v) => v)
            .SelectMany(v => v.DataFiles, (v, f) => new { v.SimulationId, f.Sha256, f.Size });
        var kept = dbContext.Sweeps.Where(s => s.WorkspaceId == workspaceId && s.SimulationId != null)
            .SelectMany(s => s.DataFiles, (s, f) => new { SimulationId = s.SimulationId!.Value, f.Sha256, f.Size });
        // The same bytes in several versions and sweeps of a simulation are one object.
        var files = await listed.Union(kept).SumAsync(f => f.Size, cancellationToken);
        return files + await dbContext.Runs.Where(r => r.WorkspaceId == workspaceId).SumAsync(r => r.RecordingBytes, cancellationToken);
    }
}
