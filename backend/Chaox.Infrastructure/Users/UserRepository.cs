using Chaox.Domain.Users;
using Chaox.Infrastructure.Database;
using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Users;

public sealed class UserRepository(ChaoxDbContext db) : IUserRepository
{
    public Task<User?> GetBySubAsync(string sub, CancellationToken cancellationToken = default) =>
        db.Users.FirstOrDefaultAsync(u => u.Sub == sub, cancellationToken);

    public Task<User?> GetByIdAsync(Guid id, CancellationToken cancellationToken = default) =>
        db.Users.FirstOrDefaultAsync(x => x.Id == id, cancellationToken);

    public async Task<IReadOnlyList<User>> GetByIdsAsync(IEnumerable<Guid> ids, CancellationToken cancellationToken = default)
    {
        var list = ids.ToList();
        return await db.Users.AsNoTracking().Where(x => list.Contains(x.Id)).ToListAsync(cancellationToken);
    }

    public Task SaveChangesAsync(CancellationToken cancellationToken = default) => db.SaveChangesAsync(cancellationToken);
}
