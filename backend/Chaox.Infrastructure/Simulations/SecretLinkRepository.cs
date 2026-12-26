using Chaox.Domain.Simulations;
using Chaox.Infrastructure.Database;
using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Simulations;

public sealed class SecretLinkRepository(ChaoxDbContext db) : ISecretLinkRepository
{
    public Task<SecretLink?> FindAsync(Guid id, CancellationToken cancellationToken = default) =>
        db.SecretLinks.AsNoTracking().SingleOrDefaultAsync(link => link.Id == id, cancellationToken);

    public async Task<IReadOnlyList<SecretLinkItem>> ListAsync(Guid simulationId, CancellationToken cancellationToken = default) =>
        await (from link in db.SecretLinks.AsNoTracking()
               where link.SimulationId == simulationId
               join r in db.Runs on link.RunId equals r.Id into runs
               from run in runs.DefaultIfEmpty()
               join s in db.Sweeps on link.SweepId equals s.Id into sweeps
               from sweep in sweeps.DefaultIfEmpty()
               orderby link.CreatedAtUtc descending, link.Id
               select new SecretLinkItem(
                   link,
                   run == null ? null : run.Name,
                   run != null ? run.CreatedAtUtc : sweep != null ? sweep.CreatedAtUtc : null,
                   sweep == null ? null : sweep.Total,
                   db.Classes.Where(c => c.Id == link.ClassId).Select(c => c.Name).FirstOrDefault()))
            .ToListAsync(cancellationToken);

    public async Task AddAsync(SecretLink link, CancellationToken cancellationToken = default)
    {
        // Concurrent requests converge on the same address. The command reads back the winning row.
        await db.Database.ExecuteSqlAsync($"""
            INSERT INTO "SecretLinks" ("Id", "SimulationId", "RunId", "SweepId", "ClassId", "CreatedAtUtc")
            VALUES ({link.Id}, {link.SimulationId}, {link.RunId}, {link.SweepId}, {link.ClassId}, {link.CreatedAtUtc})
            ON CONFLICT ("SimulationId", "RunId", "SweepId") WHERE "ClassId" IS NULL DO NOTHING
            """, cancellationToken);
    }

    public async Task DeleteAsync(SecretLink link, CancellationToken cancellationToken = default)
    {
        db.SecretLinks.Remove(link);
        try
        {
            await db.SaveChangesAsync(cancellationToken);
        }
        catch (DbUpdateConcurrencyException)
        {
            // It is gone, which is what was asked for.
        }
    }
}
