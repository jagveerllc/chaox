using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Simulations;
using Chaox.Infrastructure.Workspaces;
using Jagveer.Platform.Runtime.Accounts;
using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Users;

/// <summary>
/// Erases a person who deleted their account. Their Personal workspace is hidden first, then erased with everything in it,
/// then they leave their Teams, whose content stays. Every step starts from what is left, so that a run which can't be
/// deleted yet only stops it until the next try. The person goes last, because the other steps find their things by them.
/// </summary>
public sealed class AccountEraser(
    ChaoxDbContext db,
    ISimulationRepository simulations,
    WorkspaceContentEraser content,
    TimeProvider time) : IAccountEraser
{
    public async Task EraseAsync(string sub, CancellationToken ct)
    {
        if (await db.Users.FirstOrDefaultAsync(u => u.Sub == sub, ct) is not { } user)
            return;

        var personal = await db.Workspaces
            .Where(w => w.Kind == WorkspaceKind.Personal && db.WorkspaceMembers.Any(m => m.WorkspaceId == w.Id && m.UserId == user.Id))
            .ToListAsync(ct);
        foreach (var workspace in personal)
        {
            await simulations.MakePrivateInWorkspaceAsync(workspace.Id, ct);
            workspace.MarkDeleted(null, time.GetUtcNow().UtcDateTime);
        }
        await db.SaveChangesAsync(ct);

        foreach (var workspace in personal)
            await content.EraseAsync(workspace.Id, ct);
        db.Workspaces.RemoveRange(personal);
        await db.SaveChangesAsync(ct);

        await db.WorkspaceMembers.Where(m => m.UserId == user.Id).ExecuteDeleteAsync(ct);
        await db.WorkspaceClaimStates.Where(s => s.UserId == user.Id).ExecuteDeleteAsync(ct);
        // What they approved or declined for an assistant, and the runs they wanted to hear about, are theirs in Teams too.
        await db.ComputeReviews.Where(r => r.UserId == user.Id).ExecuteDeleteAsync(ct);
        await db.EndNotices.Where(n => n.UserId == user.Id).ExecuteDeleteAsync(ct);
        await db.Users.Where(u => u.Id == user.Id).ExecuteDeleteAsync(ct);
    }
}
