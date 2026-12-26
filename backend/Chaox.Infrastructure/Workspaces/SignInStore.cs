using Chaox.Domain.Users;
using Chaox.Domain.Workspaces;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Users;
using Jagveer.Platform.Runtime.SignIn;
using Jagveer.Platform.Runtime.Workspaces;
using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Workspaces;

/// <summary>
/// Keeps Chaox's copy of a person and their workspaces: what their newest list from Accounts says, and nothing else.
/// </summary>
/// <remarks>
/// <list type="bullet">
/// <item>The list is all the person has. A membership it doesn't name goes. The workspace and its content stay.</item>
/// <item>A workspace is shared, so its name, address and plan are never taken from a lower revision than the stored
/// one. The person's own role is taken always.</item>
/// <item>Two lists can disagree about who has an address. The workspace with the new revision gets it and the other one moves
/// aside (<see cref="Workspace.MoveAside"/>) until its own next list.</item>
/// <item>Lists can arrive at once. Revisions and issue times are concurrency tokens, so whoever saves second reads again
/// and decides on what is there by then.</item>
/// </list>
/// </remarks>
public sealed class SignInStore(ChaoxDbContext db) : ISignInStore
{
    private const int MaxAttempts = 5;

    public async Task SaveAsync(SignedInPerson person, SignedInWorkspaces? list, CancellationToken ct)
    {
        var user = await SaveUserAsync(person, ct);
        if (list is not null)
            await SaveWorkspacesAsync(user.Id, list, ct);
    }

    public async Task SaveWorkspacesAsync(string sub, SignedInWorkspaces list, CancellationToken ct)
    {
        if (await db.Users.FirstOrDefaultAsync(u => u.Sub == sub, ct) is { } user)
            await SaveWorkspacesAsync(user.Id, list, ct);
    }

    private async Task<User> SaveUserAsync(SignedInPerson person, CancellationToken ct)
    {
        if (await db.Users.FirstOrDefaultAsync(u => u.Sub == person.Sub, ct) is { } known)
        {
            if (known.TakeName(person.Name))
                await db.SaveChangesAsync(ct);
            return known;
        }

        var added = new User(person.Sub, person.Name);
        db.Users.Add(added);
        try
        {
            await db.SaveChangesAsync(ct);
            return added;
        }
        catch (DbUpdateException ex) when (EfConcurrency.IsUniqueViolation(ex))
        {
            // Their first page makes several requests at once.
            db.Entry(added).State = EntityState.Detached;
            return await db.Users.FirstAsync(u => u.Sub == person.Sub, ct);
        }
    }

    private async Task SaveWorkspacesAsync(Guid userId, SignedInWorkspaces list, CancellationToken ct)
    {
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                await ApplyAsync(userId, list, ct);
                return;
            }
            catch (DbUpdateException ex) when (attempt < MaxAttempts && (ex is DbUpdateConcurrencyException || EfConcurrency.IsUniqueViolation(ex)))
            {
                db.ChangeTracker.Clear();
            }
        }
    }

    private async Task ApplyAsync(Guid userId, SignedInWorkspaces list, CancellationToken ct)
    {
        // Tokens say when they were made in whole seconds. Finer times would refuse one from the same second.
        var issuedAt = DateTimeOffset.FromUnixTimeSeconds(list.IssuedAt.ToUnixTimeSeconds()).UtcDateTime;
        var state = await db.WorkspaceClaimStates.FindAsync([userId], ct);
        if (state is null)
            db.WorkspaceClaimStates.Add(new WorkspaceClaimState(userId, issuedAt));
        else if (!state.TryAdvance(issuedAt))
            return;

        var ids = list.Entries.Select(e => e.Id).ToList();
        var known = await db.Workspaces.Where(w => ids.Contains(w.ExternalId)).ToDictionaryAsync(w => w.ExternalId, ct);
        await MoveOthersAsideAsync(list.Entries, known, ct);

        var roles = new Dictionary<Guid, WorkspaceRole>();
        foreach (var entry in list.Entries)
        {
            var kind = entry.Kind == "personal" ? WorkspaceKind.Personal : WorkspaceKind.Team;
            var plan = entry.Entitlements.Serialize();
            if (!known.TryGetValue(entry.Id, out var workspace))
                db.Workspaces.Add(workspace = new Workspace(entry.Id, kind, entry.Name, entry.Slug, plan, entry.Revision));
            else if (workspace.Takes(entry.Revision))
                workspace.Update(kind, entry.Name, await AddressAsync(workspace, entry, ct), plan, entry.Revision);

            if (!workspace.IsDeleted)
                roles[workspace.Id] = Enum.Parse<WorkspaceRole>(entry.Role);
        }

        await SaveMembershipsAsync(userId, roles, ct);
        await db.SaveChangesAsync(ct);
    }

    /// <summary>Frees the addresses that new revisions bring. Saved on its own, because two workspaces may swap theirs.</summary>
    private async Task MoveOthersAsideAsync(
        IReadOnlyList<ClaimedWorkspace> entries, Dictionary<string, Workspace> known, CancellationToken ct)
    {
        var taken = entries.Where(e => !known.TryGetValue(e.Id, out var workspace) || e.Revision > workspace.Revision)
            .ToDictionary(e => e.Slug, e => e.Id, StringComparer.Ordinal);
        var slugs = taken.Keys.ToList();
        var holders = await db.Workspaces.Where(w => slugs.Contains(w.Slug)).ToListAsync(ct);
        foreach (var holder in holders.Where(h => taken[h.Slug] != h.ExternalId).ToList())
            holder.MoveAside();
        if (db.ChangeTracker.Entries<Workspace>().Any(w => w.State == EntityState.Modified))
            await db.SaveChangesAsync(ct);
    }

    /// <summary>
    /// The entry's address, which <see cref="MoveOthersAsideAsync"/> freed for a new revision. With the same revision the
    /// workspace may have moved aside for another one: it gets the address back once that one has left it.
    /// </summary>
    private async Task<string> AddressAsync(Workspace workspace, ClaimedWorkspace entry, CancellationToken ct) =>
        entry.Revision > workspace.Revision || entry.Slug == workspace.Slug || !await db.Workspaces.AnyAsync(w => w.Slug == entry.Slug, ct)
            ? entry.Slug
            : workspace.Slug;

    private async Task SaveMembershipsAsync(Guid userId, Dictionary<Guid, WorkspaceRole> roles, CancellationToken ct)
    {
        var memberships = await db.WorkspaceMembers.Where(m => m.UserId == userId).ToListAsync(ct);
        db.WorkspaceMembers.RemoveRange(memberships.Where(m => !roles.ContainsKey(m.WorkspaceId)));
        foreach (var (workspaceId, role) in roles)
        {
            if (memberships.Find(m => m.WorkspaceId == workspaceId) is { } membership)
                membership.SetRole(role);
            else
                db.WorkspaceMembers.Add(new WorkspaceMember(workspaceId, userId, role));
        }
    }
}
