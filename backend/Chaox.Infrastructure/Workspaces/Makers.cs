using Chaox.Application.Authorization;
using Chaox.Infrastructure.Database;
using Jagveer.Platform.Contracts.Accounts;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Profiles;
using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Workspaces;

/// <summary>Who makes what a viewer looks at (<see cref="IMakers"/>), from this instance's copies of the profiles.</summary>
public sealed class Makers(ChaoxDbContext db, ProfileDirectory people, ICallerScope? scope = null) : IMakers
{
    public async Task<IReadOnlyDictionary<Guid, ProfileSummary>> FindAsync(
        IEnumerable<Guid> workspaceIds, Guid? userId, CancellationToken cancellationToken = default)
    {
        var ids = workspaceIds.Distinct().ToList();
        if (ids.Count == 0)
            return new Dictionary<Guid, ProfileSummary>();
        var seen = people.VisibleTo(await ProfileOfAsync(userId, cancellationToken), scope?.OnlyWorkspace);
        return await db.Workspaces.Where(w => ids.Contains(w.Id) && w.DeletedAtUtc == null)
            .Join(seen, w => w.ExternalId, p => p.Id, (w, p) => new { w.Id, Maker = new ProfileSummary(p.Id, p.Kind, p.Handle, p.Name, p.Picture) })
            .ToDictionaryAsync(x => x.Id, x => x.Maker, cancellationToken);
    }

    public async Task RequirePublicAsync(Guid workspaceId, CancellationToken cancellationToken = default) =>
        await people.RequirePublicAsync(
            await db.Workspaces.Where(w => w.Id == workspaceId).Select(w => w.ExternalId).FirstOrDefaultAsync(cancellationToken)
            ?? throw new RuleException(404), cancellationToken);

    public async Task RequirePublicPersonAsync(Guid userId, CancellationToken cancellationToken = default) =>
        await people.RequirePublicAsync(await ProfileOfAsync(userId, cancellationToken) ?? throw new AccountsUnavailableException(), cancellationToken);

    /// <summary>
    /// The workspaces whose public work the user (null: a visitor) sees, for a query over simulations.
    /// </summary>
    /// <param name="followed">Only of the people and Teams that the user follows.</param>
    public async Task<IQueryable<Guid>> SeenByAsync(Guid? userId, bool followed, CancellationToken cancellationToken)
    {
        var viewer = await ProfileOfAsync(userId, cancellationToken);
        // An API key's or assistant's person may have other Teams, which are strangers to it.
        var seen = people.VisibleTo(viewer, scope?.OnlyWorkspace);
        if (followed)
            seen = seen.Where(p => db.Set<ProfileRelation>().Any(r =>
                r.Kind == RelationKinds.Follow && r.SourceId == viewer && r.TargetId == p.Id));
        return db.Workspaces.Where(w => w.DeletedAtUtc == null && seen.Any(p => p.Id == w.ExternalId)).Select(w => w.Id);
    }

    /// <summary>A person's own profile; null for a visitor, or while Accounts couldn't be asked about them yet.</summary>
    public Task<string?> ProfileOfAsync(Guid? userId, CancellationToken cancellationToken) => userId is null
        ? Task.FromResult<string?>(null)
        : db.Users.Where(u => u.Id == userId).Join(db.Set<Profile>(), u => u.Sub, p => p.Sub, (_, p) => p.Id)
            .FirstOrDefaultAsync(cancellationToken);
}
