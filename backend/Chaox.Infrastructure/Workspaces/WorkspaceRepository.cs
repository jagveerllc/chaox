using Chaox.Domain.Workspaces;
using Chaox.Infrastructure.Database;
using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Workspaces;

public sealed class WorkspaceRepository(ChaoxDbContext db) : IWorkspaceRepository
{
    public async Task<Workspace?> GetByIdAsync(Guid id, CancellationToken cancellationToken = default) =>
        await db.Workspaces.FindAsync([id], cancellationToken);

    public async Task<IReadOnlyList<Workspace>> GetByIdsAsync(IEnumerable<Guid> ids, CancellationToken cancellationToken = default)
    {
        var list = ids.Distinct().ToList();
        if (list.Count == 0)
            return [];
        return await db.Workspaces.AsNoTracking().Where(w => list.Contains(w.Id)).ToListAsync(cancellationToken);
    }

    public Task<Workspace?> GetBySlugAsync(string slug, CancellationToken cancellationToken = default)
    {
        var normalized = slug.Trim().ToLowerInvariant();
        return db.Workspaces.FirstOrDefaultAsync(w => w.Slug == normalized && w.DeletedAtUtc == null, cancellationToken);
    }

    public async Task<IReadOnlyList<WorkspaceMembership>> ListForUserAsync(Guid userId, CancellationToken cancellationToken = default)
    {
        var rows = await (
                from member in db.WorkspaceMembers.AsNoTracking()
                join workspace in db.Workspaces.AsNoTracking() on member.WorkspaceId equals workspace.Id
                where member.UserId == userId && workspace.DeletedAtUtc == null
                select new { workspace, member.Role, member.JoinedAtUtc })
            .ToListAsync(cancellationToken);
        return rows.Select(r => new WorkspaceMembership(r.workspace, r.Role, r.JoinedAtUtc)).ToList();
    }

    public Task<Workspace?> GetPersonalAsync(Guid userId, CancellationToken cancellationToken = default) =>
        (from member in db.WorkspaceMembers
         join workspace in db.Workspaces on member.WorkspaceId equals workspace.Id
         where member.UserId == userId && member.Role == WorkspaceRole.Owner
             && workspace.Kind == WorkspaceKind.Personal && workspace.DeletedAtUtc == null
         orderby workspace.CreatedAtUtc
         select workspace)
        .FirstOrDefaultAsync(cancellationToken);

    public async Task<WorkspaceMember?> GetMemberAsync(Guid workspaceId, Guid userId, CancellationToken cancellationToken = default) =>
        await db.WorkspaceMembers.FindAsync([workspaceId, userId], cancellationToken);

    public async Task<IReadOnlyList<WorkspaceMember>> ListOwnersAsync(
        IEnumerable<Guid> workspaceIds, CancellationToken cancellationToken = default)
    {
        var ids = workspaceIds.Distinct().ToList();
        if (ids.Count == 0)
            return [];
        return await db.WorkspaceMembers
            .AsNoTracking()
            .Where(m => ids.Contains(m.WorkspaceId) && m.Role == WorkspaceRole.Owner)
            .ToListAsync(cancellationToken);
    }
}
