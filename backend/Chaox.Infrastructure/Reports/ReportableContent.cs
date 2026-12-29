using System.Security.Cryptography;
using System.Text;
using Chaox.Application.Authorization;
using Chaox.Application.Comments;
using Chaox.Application.Simulations.Thumbnails;
using Chaox.Domain.Comments;
using Chaox.Domain.Simulations;
using Chaox.Infrastructure.Database;
using Jagveer.Platform.Contracts.Accounts;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Accounts;
using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Reports;

/// <summary>
/// What people can report here: a simulation or a comment. Accounts has the queue and decides. This copies what the person sees
/// and marks what Accounts says is hidden (<see cref="Simulation.HiddenAtUtc"/>, <see cref="Comment.HiddenAtUtc"/>), which
/// every read checks.
/// </summary>
public sealed class ReportableContent(
    ChaoxDbContext db, IAccessControlService access, ICommentRepository comments, CommentAccess commentAccess, ThumbnailObjects thumbnails,
    AppInstance app) : IReportableContent
{
    private const string SimulationKind = "simulation";
    private const string CommentKind = "comment";

    public async Task<ReportedItem?> CopyAsync(string kind, string id, string reporterSub, CancellationToken ct)
    {
        if (!Guid.TryParseExact(id, "D", out var itemId))
            return null;
        var reporter = await db.Users.Where(u => u.Sub == reporterSub).Select(u => (Guid?)u.Id).FirstOrDefaultAsync(ct);
        return kind switch
        {
            SimulationKind => await CopySimulationAsync(itemId, reporter, ct),
            CommentKind => await CopyCommentAsync(itemId, reporter, ct),
            _ => null
        };
    }

    private async Task<ReportedItem?> CopyCommentAsync(Guid id, Guid? reporter, CancellationToken ct)
    {
        if (await comments.FindAsync(id, ct) is not { } comment)
            return null;
        var (target, about) = comment switch
        {
            { RunId: { } run } => (new CommentTarget(CommentTargetKind.Run, run), "a run"),
            { SweepId: { } sweep } => (new CommentTarget(CommentTargetKind.Sweep, sweep), "a sweep"),
            _ => (new CommentTarget(CommentTargetKind.Draft, comment.SimulationId), "the draft")
        };
        try
        {
            var reader = await commentAccess.RequireAsync(target, reporter, ct);
            if (!await comments.CanReportAsync(id, reporter, reader.Editor, ct)) return null;
        }
        catch (RuleException)
        {
            return null;
        }
        var simulation = await db.Simulations.Where(s => s.Id == comment.SimulationId).Select(s => s.Name).FirstOrDefaultAsync(ct);
        return new ReportedItem(CommentKind, $"{id:D}", "1", $"{app.PublicUrl}/simulations/{comment.SimulationId:D}")
        {
            Author = new ReportedAuthor(Sub: await db.Users.Where(u => u.Id == comment.AuthorUserId).Select(u => u.Sub).SingleAsync(ct)),
            Title = $"A comment on {simulation}",
            Text = comment.Text,
            Context = $"It is on {about} of this simulation, for its workspace and for people with its secret link."
        };
    }

    private async Task<ReportedItem?> CopySimulationAsync(Guid id, Guid? reporter, CancellationToken ct)
    {
        // What is only for its workspace isn't reported here.
        if (await db.Simulations.AsNoTracking().Include(s => s.Versions).FirstOrDefaultAsync(s => s.Id == id, ct) is not { } simulation)
            return null;
        var shown = await ContentAccess.IsOpenToAsync(access, reporter, simulation, ct)
            ? simulation.Versions.Where(v => v.IsPublished).MaxBy(v => v.VersionNumber)
            : await ContentAccess.OpensDraftAsync(access, reporter, simulation, ct) ? simulation.GetCurrentVersion() : null;
        // A secret link to a run or a sweep shows that and the simulation's name.
        var link = await access.GetSecretLinkAsync(reporter, ct) is { } opened && opened.SimulationId == simulation.Id ? opened : null;
        if (shown is null && link is null)
            return null;
        var picture = simulation.ThumbnailSha256 is { } sha256 && thumbnails.Enabled && shown is { IsPublished: true }
            ? await thumbnails.DownloadAsync(simulation.Id, sha256, ct)
            : null;
        var code = shown is null ? null : await db.VersionCodes.Where(c => c.Id == shown.Id).Select(c => c.Source).SingleAsync(ct);
        string?[] texts = shown is null ? [] : [simulation.Description, simulation.Readme, shown.Notes, code];
        return new ReportedItem(SimulationKind, $"{id:D}",
            Version([shown?.Id, shown is { IsLocked: false } ? code : null, simulation.Name, simulation.Description, simulation.Readme, simulation.ThumbnailSha256]),
            $"{app.PublicUrl}/simulations/{id:D}")
        {
            Author = new ReportedAuthor(WorkspaceId: await db.Workspaces.Where(w => w.Id == simulation.WorkspaceId).Select(w => w.ExternalId).SingleAsync(ct)),
            Title = simulation.Name,
            Text = string.Join("\n\n", texts.Where(text => !string.IsNullOrWhiteSpace(text))),
            Context = link switch
            {
                { RunId: not null } => "A secret link to a run of this simulation.",
                { SweepId: not null } => "A secret link to a sweep of this simulation.",
                not null => "A secret link to the draft of this simulation.",
                null => null
            },
            Images = picture is null ? [] : [new ReportedImage(ThumbnailPng.ContentType, picture)]
        };
    }

    public async Task SetHiddenAsync(ReportDecision decision, CancellationToken ct)
    {
        if (!Guid.TryParseExact(decision.ItemId, "D", out var id))
            return;
        // The worker saves it together with its place in the list of decisions.
        DateTime? hiddenAt = decision.Hidden ? decision.DecidedAt.UtcDateTime : null;
        if (decision.Kind == CommentKind)
            (await db.Comments.FirstOrDefaultAsync(c => c.Id == id, ct))?.Hide(hiddenAt);
        // Also one in the Deleted list, which can be restored.
        else if (decision.Kind == SimulationKind)
            (await db.Simulations.IgnoreQueryFilters().FirstOrDefaultAsync(s => s.Id == id, ct))?.Hide(hiddenAt);
    }

    /// <summary>Changes whenever something that others see does.</summary>
    private static string Version(IEnumerable<object?> parts) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(string.Join('|', parts))))[..32];
}
