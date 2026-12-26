using Chaox.Domain.Simulations;
using Chaox.Infrastructure.Database;
using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Simulations;

public sealed class ComputeReviewRepository(ChaoxDbContext db) : IComputeReviewRepository
{
    public async Task AddAsync(ComputeReview review, CancellationToken ct)
    {
        db.ComputeReviews.Add(review);
        await db.SaveChangesAsync(ct);
    }

    public Task<ComputeReview?> GetForUserAsync(Guid id, Guid userId, CancellationToken ct) =>
        db.ComputeReviews.SingleOrDefaultAsync(x => x.Id == id && x.UserId == userId, ct);

    public Task<ComputeReview> GetCommittedAsync(Guid id, CancellationToken ct)
    {
        db.ChangeTracker.Clear();
        return db.ComputeReviews.SingleAsync(x => x.Id == id, ct);
    }

    public async Task StageResultAsync(Guid reviewId, Guid simulationId, Guid userId, Guid resultId, bool sweep, CancellationToken ct)
    {
        var review = await db.ComputeReviews.SingleAsync(x => x.Id == reviewId &&
            x.SimulationId == simulationId && x.UserId == userId && x.Sweep == sweep, ct);
        review.RecordResult(resultId);
    }

    public Task SaveChangesAsync(CancellationToken ct) => EfConcurrency.SaveChangesAsync(db, ct);

    public async Task CleanUpAsync(DateTime now, CancellationToken ct)
    {
        var timedOut = now - ComputeReview.DispatchTimeout;
        await db.ComputeReviews.Where(x => x.Status == ComputeReviewStatus.Dispatching && (x.DecidedAtUtc ?? x.ExpiresAtUtc) <= timedOut)
            .ExecuteUpdateAsync(update => update.SetProperty(x => x.Status, ComputeReviewStatus.Failed), ct);
        var expired = now - ComputeReview.Retention;
        await db.ComputeReviews.Where(x => x.ExpiresAtUtc < expired).ExecuteDeleteAsync(ct);
    }
}
