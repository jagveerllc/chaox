using Chaox.Domain;
using Chaox.Domain.Runs;
using Chaox.Domain.Sweeps;
using Chaox.Infrastructure.Database;
using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Simulations;

public sealed class EndNoticeRepository(ChaoxDbContext db) : IEndNoticeRepository
{
    private static readonly RunStatus[] RunGoing = [RunStatus.Queued, RunStatus.Running];
    private static readonly SweepStatus[] SweepGoing = [SweepStatus.Queued, SweepStatus.Running];

    public async Task<IReadOnlyList<EndNotice>> ListAsync(Guid userId, CancellationToken cancellationToken = default) =>
        await db.EndNotices.AsNoTracking().Where(n => n.UserId == userId).ToListAsync(cancellationToken);

    public async Task<IReadOnlyList<EndNotice>> GetDueAsync(int limit, CancellationToken cancellationToken = default) =>
        await db.EndNotices.AsNoTracking()
            .Where(n => db.Runs.Any(r => r.Id == n.RunId && !RunGoing.Contains(r.Status)) ||
                        db.Sweeps.Any(s => s.Id == n.SweepId && !SweepGoing.Contains(s.Status) && s.ResultsComplete))
            .OrderBy(n => n.Id).Take(limit).ToListAsync(cancellationToken);

    public async Task AddAsync(EndNotice notice, CancellationToken cancellationToken = default)
    {
        if (await Of(notice.UserId, notice.RunId, notice.SweepId).AnyAsync(cancellationToken))
            return;
        db.EndNotices.Add(notice);
        try
        {
            await EfConcurrency.SaveChangesAsync(db, cancellationToken);
        }
        catch (UniqueConstraintException)
        {
            // The person has just asked from another tab.
        }
    }

    public async Task RemoveAsync(Guid userId, Guid? runId, Guid? sweepId, CancellationToken cancellationToken = default)
    {
        if (await Of(userId, runId, sweepId).FirstOrDefaultAsync(cancellationToken) is not { } notice)
            return;
        db.EndNotices.Remove(notice);
        try
        {
            await db.SaveChangesAsync(cancellationToken);
        }
        catch (DbUpdateConcurrencyException)
        {
            // It is gone, which is what was asked for.
        }
    }

    private IQueryable<EndNotice> Of(Guid userId, Guid? runId, Guid? sweepId) =>
        db.EndNotices.Where(n => n.UserId == userId && n.RunId == runId && n.SweepId == sweepId);
}
