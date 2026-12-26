using Chaox.Application.Authorization;
using Chaox.Application.Classes;
using Chaox.Domain;
using Chaox.Domain.Simulations;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Workspaces;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Runtime.Profiles;
using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Simulations;

public sealed class ClassRepository(ChaoxDbContext db, ProfileDirectory people, Makers makers) : IClassRepository
{
    public Task<SimulationClass?> LockAsync(Guid id, CancellationToken cancellationToken) =>
        db.Classes.FromSql($"""SELECT * FROM "Classes" WHERE "Id" = {id} FOR UPDATE""")
            .AsNoTracking().SingleOrDefaultAsync(cancellationToken);

    public Task<SimulationClass?> FindAsync(Guid id, CancellationToken cancellationToken = default) =>
        db.Classes.FirstOrDefaultAsync(c => c.Id == id, cancellationToken);

    public async Task<IReadOnlyList<ClassItem>> ListAsync(Guid simulationId, CancellationToken cancellationToken = default) =>
        await db.Classes.AsNoTracking().Where(c => c.SimulationId == simulationId)
            .OrderByDescending(c => c.CreatedAtUtc).ThenBy(c => c.Id)
            .Select(c => new ClassItem(
                c,
                db.SimulationVersions.Where(v => v.Id == c.VersionId).Select(v => v.VersionNumber).First(),
                db.SecretLinks.Count(l => l.ClassId == c.Id && db.Simulations.Any(s => s.Id == l.SimulationId))))
            .ToListAsync(cancellationToken);

    public async Task AddAsync(SimulationClass of, CancellationToken cancellationToken = default)
    {
        db.Classes.Add(of);
        await SaveChangesAsync(cancellationToken);
    }

    public Task SaveChangesAsync(CancellationToken cancellationToken = default) => EfConcurrency.SaveChangesAsync(db, cancellationToken);

    public async Task DeleteAsync(SimulationClass of, CancellationToken cancellationToken = default)
    {
        db.Classes.Remove(of);
        try
        {
            await db.SaveChangesAsync(cancellationToken);
        }
        catch (DbUpdateConcurrencyException)
        {
            // It is gone, which is what was asked for.
        }
    }

    public Task<Guid?> FindCopyAsync(Guid classId, Guid userId, CancellationToken cancellationToken = default) =>
        db.SecretLinks.Where(l => l.ClassId == classId && db.Simulations.Any(s => s.Id == l.SimulationId && s.CreatedByUserId == userId))
            .Select(l => (Guid?)l.SimulationId).FirstOrDefaultAsync(cancellationToken);

    public Task<string?> FindNameByCopyAsync(Guid simulationId, CancellationToken cancellationToken = default) =>
        db.Classes.Where(c => db.SecretLinks.Any(l => l.SimulationId == simulationId && l.ClassId == c.Id))
            .Select(c => c.Name).FirstOrDefaultAsync(cancellationToken);

    public Task<int> CountCopiesAsync(Guid classId, CancellationToken cancellationToken = default) =>
        db.SecretLinks.CountAsync(l => l.ClassId == classId && db.Simulations.Any(s => s.Id == l.SimulationId), cancellationToken);

    public async Task AddCopyAsync(Guid classId, Simulation copy, DateTime now, CancellationToken cancellationToken = default)
    {
        db.SecretLinks.RemoveRange(await db.SecretLinks.IgnoreQueryFilters()
            .Where(l => l.ClassId == classId && db.Simulations.Any(s => s.Id == l.SimulationId && s.CreatedByUserId == copy.CreatedByUserId))
            .ToListAsync(cancellationToken));
        db.Simulations.Add(copy);
        db.SecretLinks.Add(SecretLink.OfClass(classId, copy.Id, now));
        await SaveChangesAsync(cancellationToken);
    }

    public async Task<ListPage<ClassCopy>> ListCopiesAsync(
        Guid classId, Guid readerId, string? cursor, int? limit, CancellationToken cancellationToken = default)
    {
        var seen = people.VisibleTo(await makers.ProfileOfAsync(readerId, cancellationToken));
        var page = await db.SecretLinks.AsNoTracking()
            .Where(l => l.ClassId == classId && db.Simulations.Any(s => s.Id == l.SimulationId && s.HiddenAtUtc == null &&
                db.Workspaces.Any(w => w.Id == s.WorkspaceId && seen.Any(p => p.Id == w.ExternalId))))
            .NewestFirstAsync(cursor, limit, cancellationToken);
        var ids = page.Items.Select(l => l.SimulationId).ToList();
        var copies = await db.Simulations.Where(s => ids.Contains(s.Id))
            .Select(s => new { s.Id, s.WorkspaceId, SavedAtUtc = s.Versions.Max(v => v.LastUpdatedAtUtc) })
            .ToDictionaryAsync(s => s.Id, cancellationToken);
        var students = await makers.FindAsync(copies.Values.Select(c => c.WorkspaceId), readerId, cancellationToken);
        // What was deleted since the first of these queries is left out.
        return page.With(page.Items
            .Where(l => copies.TryGetValue(l.SimulationId, out var copy) && students.ContainsKey(copy.WorkspaceId))
            .Select(l => new ClassCopy(l, students[copies[l.SimulationId].WorkspaceId], copies[l.SimulationId].SavedAtUtc)).ToList());
    }
}
