using Chaox.Application.Agents;
using Chaox.Application.Authorization;
using Chaox.Application.Comments;
using Chaox.Application.Entitlements;
using Chaox.Domain;
using Chaox.Domain.Comments;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Workspaces;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Contracts.Accounts;
using Jagveer.Platform.Runtime.Profiles;
using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Comments;

public sealed class CommentRepository(ChaoxDbContext db, ProfileDirectory people, Makers makers, SecretLinkAddresses links, TimeProvider time) : ICommentRepository
{
    /// <summary>How many of those who commented before are told about a comment: the last ones.</summary>
    private const int Told = 50;

    private const int CountUpTo = 100;

    public Task<Comment?> FindAsync(Guid id, CancellationToken cancellationToken = default) =>
        db.Comments.FirstOrDefaultAsync(c => c.Id == id, cancellationToken);

    public async Task<bool> CanReportAsync(Guid id, Guid? readerId, bool editor, CancellationToken cancellationToken) =>
        await Visible(await makers.ProfileOfAsync(readerId, cancellationToken), readerId, editor)
            .AnyAsync(c => c.Id == id && c.HiddenAtUtc == null, cancellationToken);

    private IQueryable<Comment> Visible(string? profile, Guid? readerId, bool editor)
    {
        var authors = people.VisibleTo(profile);
        if (editor)
        {
            var (seen, everyone) = (authors, people.VisibleTo(null));
            authors = db.Set<Profile>().Where(p => seen.Any(s => s.Id == p.Id) || everyone.Any(e => e.Id == p.Id));
        }
        return db.Comments.AsNoTracking().Where(c => c.AuthorUserId == readerId ||
            c.HiddenAtUtc == null && db.Users.Any(u => u.Id == c.AuthorUserId && authors.Any(p => p.Sub == u.Sub)));
    }

    public async Task<ListPage<CommentView>> ListAsync(
        CommentPlace place, Guid? readerId, bool editor, string? cursor, int? limit, CancellationToken cancellationToken = default)
    {
        var profile = await makers.ProfileOfAsync(readerId, cancellationToken);
        var page = await Visible(profile, readerId, editor)
            .Where(c => c.SimulationId == place.SimulationId && c.RunId == place.RunId && c.SweepId == place.SweepId)
            .NewestFirstAsync(cursor, limit, cancellationToken);
        return page.With(await ViewsAsync(page.Items, readerId, profile, cancellationToken));
    }

    public async Task<CommentView> ViewAsync(Comment comment, Guid readerId, CancellationToken cancellationToken = default) =>
        (await ViewsAsync([comment], readerId, await makers.ProfileOfAsync(readerId, cancellationToken), cancellationToken))[0];

    public async Task<ListPage<OwnComment>> ListByAuthorAsync(
        Guid authorId, string? cursor, int? limit, CancellationToken cancellationToken = default)
    {
        var page = await db.Comments.AsNoTracking().Where(c => c.AuthorUserId == authorId).NewestFirstAsync(cursor, limit, cancellationToken);
        var locations = await LocationsAsync(page.Items, authorId, cancellationToken);
        return page.With(page.Items.Select(c => new OwnComment(c, locations.GetValueOrDefault(c.Id))).ToList());
    }

    public async Task AddAsync(Comment comment, Guid makerId, CancellationToken cancellationToken = default)
    {
        var before = await db.Comments
            .Where(c => c.SimulationId == comment.SimulationId && c.RunId == comment.RunId && c.SweepId == comment.SweepId)
            .GroupBy(c => c.AuthorUserId).OrderByDescending(g => g.Max(c => c.CreatedAtUtc)).Select(g => g.Key)
            .Take(Told).ToListAsync(cancellationToken);
        Guid? draft = comment.RunId is null && comment.SweepId is null ? comment.SimulationId : null;
        // Whoever made it may have deleted their account since.
        var told = await db.Users.Where(u => u.Id != comment.AuthorUserId && (u.Id == makerId || before.Contains(u.Id) ||
                db.Classes.Any(c => c.CreatedByUserId == u.Id && db.SecretLinks.Any(l => l.ClassId == c.Id && l.SimulationId == draft))))
            .Select(u => u.Id).ToListAsync(cancellationToken);
        db.Comments.Add(comment);
        db.CommentNotices.AddRange(told.Select(userId => new CommentNotice(userId, comment.Id)));
        await EfConcurrency.SaveChangesAsync(db, cancellationToken);
    }

    public async Task DeleteAsync(Comment comment, CancellationToken cancellationToken = default)
    {
        db.Comments.Remove(comment);
        try
        {
            await db.SaveChangesAsync(cancellationToken);
        }
        catch (DbUpdateConcurrencyException)
        {
            // It is gone, which is what was asked for.
        }
    }

    public async Task<ListPage<CommentNews>> ListNewsAsync(
        Guid userId, bool unread, string? cursor, int? limit, CancellationToken cancellationToken = default)
    {
        var page = await (await NewsAsync(userId, unread, cancellationToken)).AsNoTracking().NewestFirstAsync(cursor, limit, cancellationToken);
        var ids = page.Items.Select(c => c.Id).ToList();
        var read = await db.CommentNotices.Where(n => n.UserId == userId && ids.Contains(n.CommentId))
            .ToDictionaryAsync(n => n.CommentId, n => n.ReadAtUtc, cancellationToken);
        var theirs = await db.Comments.Where(c => ids.Contains(c.Id) && (
                c.RunId != null ? db.Runs.Any(r => r.Id == c.RunId && r.CreatedByUserId == userId)
                : c.SweepId != null ? db.Sweeps.Any(s => s.Id == c.SweepId && s.CreatedByUserId == userId)
                : db.Simulations.Any(s => s.Id == c.SimulationId && s.CreatedByUserId == userId)))
            .Select(c => c.Id).ToListAsync(cancellationToken);
        var locations = await LocationsAsync(page.Items, userId, cancellationToken);
        var authors = await AuthorsAsync(page.Items, cancellationToken);
        // What was deleted since the first of these queries is left out.
        return page.With(page.Items
            .Where(c => read.ContainsKey(c.Id) && locations.ContainsKey(c.Id) && authors.ContainsKey(c.AuthorUserId))
            .Select(c => new CommentNews(c, authors[c.AuthorUserId], locations[c.Id], theirs.Contains(c.Id), read[c.Id])).ToList());
    }

    public async Task<int> CountNewsAsync(Guid userId, DateTime? sinceUtc, CancellationToken cancellationToken = default) =>
        await (await NewsAsync(userId, unread: true, cancellationToken))
            .Where(c => sinceUtc == null || c.CreatedAtUtc > sinceUtc)
            .OrderByDescending(c => c.CreatedAtUtc).Take(CountUpTo).CountAsync(cancellationToken);

    public async Task ReadNewsAsync(
        Guid userId, IReadOnlyCollection<Guid>? commentIds, DateTime now, CancellationToken cancellationToken = default)
    {
        foreach (var notice in await db.CommentNotices
                     .Where(n => n.UserId == userId && n.ReadAtUtc == null && (commentIds == null || commentIds.Contains(n.CommentId)))
                     .ToListAsync(cancellationToken))
            notice.Read(now);
        await EfConcurrency.SaveChangesAsync(db, cancellationToken);
    }

    public async Task<IReadOnlyList<UnreadNews>> ListUnreadAsync(DateTime fromUtc, DateTime toUtc, CancellationToken cancellationToken = default)
    {
        var latest = db.CommentNotices.Where(n => n.ReadAtUtc == null)
            .Join(db.Comments, n => n.CommentId, c => c.Id, (n, c) => new { n.UserId, c.CreatedAtUtc })
            .Where(x => x.CreatedAtUtc > fromUtc && x.CreatedAtUtc <= toUtc)
            .GroupBy(x => x.UserId).Select(g => new { UserId = g.Key, AtUtc = g.Max(x => x.CreatedAtUtc) });
        return await db.Users.Join(latest, u => u.Id, l => l.UserId,
                (u, l) => new UnreadNews(u.Sub, l.AtUtc, u.NotificationsSeenAtUtc, u.NotificationsMailedAtUtc))
            .ToListAsync(cancellationToken);
    }

    /// <summary>The comments that the person is told about, as far as they can open them and see who wrote them.</summary>
    private async Task<IQueryable<Comment>> NewsAsync(Guid userId, bool unread, CancellationToken cancellationToken)
    {
        var authors = people.VisibleTo(await makers.ProfileOfAsync(userId, cancellationToken));
        var opened = await LinksOfAsync(userId, authors, cancellationToken);
        return OpenTo(userId, opened).Where(c => c.HiddenAtUtc == null &&
            db.CommentNotices.Any(n => n.UserId == userId && n.CommentId == c.Id && (!unread || n.ReadAtUtc == null)) &&
            db.Users.Any(u => u.Id == c.AuthorUserId && authors.Any(p => p.Sub == u.Sub)));
    }

    /// <summary>The comments where the person can open what they are about: as a member of its workspace, or through a link.</summary>
    private IQueryable<Comment> OpenTo(Guid userId, IQueryable<SecretLink> opened)
    {
        return from c in db.Comments
               join s in db.Simulations on c.SimulationId equals s.Id
               join w in db.Workspaces on s.WorkspaceId equals w.Id
               where w.DeletedAtUtc == null && (db.WorkspaceMembers.Any(m => m.WorkspaceId == w.Id && m.UserId == userId) ||
                   opened.Any(l => l.SimulationId == c.SimulationId && l.RunId == c.RunId && l.SweepId == c.SweepId))
               select c;
    }

    /// <summary>
    /// The secret links that open something for the person: those they commented with, and those of the classes of a simulation
    /// that they can edit. Nobody is told of another link, or of one made after theirs was switched off.
    /// </summary>
    private async Task<IQueryable<SecretLink>> LinksOfAsync(Guid userId, IQueryable<Profile> seen, CancellationToken cancellationToken)
    {
        // PlanAt interprets the Accounts snapshot, including scheduled expiry. Limit that work to the
        // reader's editable workspaces, then filter links in SQL before pagination and notification counts.
        var editable = await db.Workspaces.AsNoTracking().Where(w => w.DeletedAtUtc == null &&
            db.WorkspaceMembers.Any(m => m.WorkspaceId == w.Id && m.UserId == userId && m.Role != WorkspaceRole.Viewer))
            .ToListAsync(cancellationToken);
        var included = editable.Where(w => w.PlanAt(time).Included).Select(w => w.Id).ToArray();
        var everyone = people.VisibleTo(null);
        return from l in db.SecretLinks
               join s in db.Simulations on l.SimulationId equals s.Id
               join w in db.Workspaces on s.WorkspaceId equals w.Id
               where s.HiddenAtUtc == null && (
                   l.ClassId == null && everyone.Any(p => p.Id == w.ExternalId) &&
                   db.Comments.Any(own => own.AuthorUserId == userId && own.LinkId == l.Id) ||
                   seen.Any(p => p.Id == w.ExternalId) && db.Classes.Any(c => c.Id == l.ClassId && db.Simulations.Any(of =>
                       of.Id == c.SimulationId && of.HiddenAtUtc == null && included.Contains(of.WorkspaceId) &&
                       db.WorkspaceMembers.Any(m => m.WorkspaceId == of.WorkspaceId && m.UserId == userId && m.Role != WorkspaceRole.Viewer))))
               select l;
    }

    private async Task<Dictionary<Guid, CommentLocation>> LocationsAsync(
        IReadOnlyList<Comment> comments, Guid userId, CancellationToken cancellationToken)
    {
        var ids = comments.Select(c => c.Id).ToList();
        var seen = people.VisibleTo(await makers.ProfileOfAsync(userId, cancellationToken));
        var opened = await LinksOfAsync(userId, seen, cancellationToken);
        var found = await (from c in OpenTo(userId, opened)
                           where ids.Contains(c.Id)
                           join s in db.Simulations on c.SimulationId equals s.Id
                           join w in db.Workspaces on s.WorkspaceId equals w.Id
                           select new
                           {
                               c.Id, s.Name, w.Slug,
                               Role = db.WorkspaceMembers.Where(m => m.WorkspaceId == w.Id && m.UserId == userId).Select(m => (WorkspaceRole?)m.Role).FirstOrDefault(),
                               Link = opened.Where(l => l.SimulationId == c.SimulationId && l.RunId == c.RunId && l.SweepId == c.SweepId)
                                   .Select(l => new { l.Id, Class = db.Classes.Where(of => of.Id == l.ClassId).Select(of => of.Name).FirstOrDefault() }).FirstOrDefault()
                           })
            .ToDictionaryAsync(x => x.Id, cancellationToken);
        return comments.Where(c => found.ContainsKey(c.Id)).ToDictionary(c => c.Id, c =>
        {
            var at = found[c.Id];
            return at.Role is not null
                ? new CommentLocation(at.Name, SimulationLinks.Comments(c.Place, at.Slug))
                : new CommentLocation(at.Name, links.CommentsOf(at.Link!.Id), at.Link.Class);
        });
    }

    private async Task<List<CommentView>> ViewsAsync(
        IReadOnlyList<Comment> comments, Guid? readerId, string? readerProfile, CancellationToken cancellationToken)
    {
        var authors = await AuthorsAsync(comments, cancellationToken);
        var ids = authors.Values.Select(a => a.Id).ToList();
        var pages = await people.PagesFor(readerProfile).Where(p => ids.Contains(p.Id)).Select(p => p.Id).ToListAsync(cancellationToken);
        return comments.Select(c =>
        {
            var author = authors.GetValueOrDefault(c.AuthorUserId);
            if (author is { Handle: { } handle } && !pages.Contains(author.Id))
                author = author with { Handle = null, Name = author.Name ?? "@" + handle };
            return new CommentView(c, author, c.AuthorUserId == readerId);
        }).ToList();
    }

    private async Task<Dictionary<Guid, ProfileSummary>> AuthorsAsync(IReadOnlyList<Comment> comments, CancellationToken cancellationToken)
    {
        var ids = comments.Select(c => c.AuthorUserId).Distinct().ToList();
        return await db.Users.Where(u => ids.Contains(u.Id))
            .Join(db.Set<Profile>(), u => u.Sub, p => p.Sub, (u, p) => new { u.Id, Author = new ProfileSummary(p.Id, p.Kind, p.Handle, p.Name, p.Picture) })
            .ToDictionaryAsync(x => x.Id, x => x.Author, cancellationToken);
    }
}
