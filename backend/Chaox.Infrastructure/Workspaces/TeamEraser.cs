using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Users;
using Jagveer.Platform.Runtime.Accounts;
using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Workspaces;

/// <summary>
/// Erases a Team that was deleted in Accounts: hidden first, then its API keys, content and memberships go. Its row stays,
/// with the revision that deleted it, so that a token from before can't bring it back.
/// </summary>
public sealed class TeamEraser(
    ChaoxDbContext db,
    ISimulationRepository simulations,
    WorkspaceContentEraser content,
    TimeProvider time) : ITeamEraser
{
    public async Task<IReadOnlyList<string>> ListAsync(string? after, int limit, CancellationToken ct) =>
        await db.Workspaces.AsNoTracking()
            .Where(w => w.Kind == WorkspaceKind.Team && w.ErasedAtUtc == null)
            .Where(w => after == null || string.Compare(w.ExternalId, after) > 0)
            .OrderBy(w => w.ExternalId).Select(w => w.ExternalId).Take(limit).ToListAsync(ct);

    public async Task EraseAsync(string workspaceId, long? revision, CancellationToken ct)
    {
        if (await db.Workspaces.SingleOrDefaultAsync(w => w.ExternalId == workspaceId && w.ErasedAtUtc == null, ct) is not { } team)
            return;
        await simulations.MakePrivateInWorkspaceAsync(team.Id, ct);
        team.MarkDeleted(revision, time.GetUtcNow().UtcDateTime);
        await db.SaveChangesAsync(ct);

        await content.EraseAsync(team.Id, ct);
        await db.WorkspaceMembers.Where(m => m.WorkspaceId == team.Id).ExecuteDeleteAsync(ct);
        team.MarkErased(time.GetUtcNow().UtcDateTime);
        await db.SaveChangesAsync(ct);
    }
}
