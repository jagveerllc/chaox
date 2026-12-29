using Chaox.Application.Authorization;
using Chaox.Infrastructure.Database;
using Jagveer.Platform.Runtime.Accounts;
using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Reports;

/// <summary>
/// Each feed cursor commits in the same transaction as the changes it identifies. Include the epoch for Support
/// so switching authority or restoring a feed cannot reuse a previous generation of anonymous responses.
/// </summary>
public sealed class VisibilityVersion(ChaoxDbContext db) : IVisibilityVersion
{
    public async Task<string> ReadAsync(CancellationToken cancellationToken)
    {
        var feeds = await db.Set<FeedCursor>().AsNoTracking()
            .Where(c => c.Feed == "report-decisions" || c.Feed == "profile-changes" || c.Feed.StartsWith("support-"))
            .OrderBy(c => c.Feed).ToListAsync(cancellationToken);
        return string.Join(",", feeds.Select(c => $"{c.Feed}:{c.Position}"));
    }
}
