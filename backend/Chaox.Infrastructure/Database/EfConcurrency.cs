using Chaox.Domain;
using Microsoft.EntityFrameworkCore;
using Npgsql;

namespace Chaox.Infrastructure.Database;

internal static class EfConcurrency
{
    public static bool IsUniqueViolation(DbUpdateException exception) =>
        exception.InnerException is PostgresException postgres &&
        postgres.SqlState == PostgresErrorCodes.UniqueViolation;

    public static bool IsForeignKeyViolation(DbUpdateException exception) =>
        exception.InnerException is PostgresException postgres &&
        postgres.SqlState is PostgresErrorCodes.ForeignKeyViolation or PostgresErrorCodes.RestrictViolation;

    public static async Task SaveChangesAsync(DbContext dbContext, CancellationToken cancellationToken)
    {
        try
        {
            await dbContext.SaveChangesAsync(cancellationToken);
        }
        catch (DbUpdateConcurrencyException)
        {
            foreach (var entry in dbContext.ChangeTracker.Entries().ToList())
            {
                if (entry.State == EntityState.Added)
                {
                    entry.State = EntityState.Detached;
                }
                else if (entry.State is EntityState.Modified or EntityState.Deleted)
                {
                    await entry.ReloadAsync(cancellationToken);
                }
            }

            throw new ConcurrencyConflictException();
        }
        catch (DbUpdateException ex) when (IsUniqueViolation(ex))
        {
            foreach (var entry in dbContext.ChangeTracker.Entries().ToList())
            {
                if (entry.State == EntityState.Added)
                {
                    entry.State = EntityState.Detached;
                }
                else if (entry.State == EntityState.Modified)
                {
                    await entry.ReloadAsync(cancellationToken);
                }
            }

            throw new UniqueConstraintException();
        }
        catch (DbUpdateException ex) when (IsForeignKeyViolation(ex))
        {
            // Nothing was saved. What was added or deleted is forgotten (read again when needed); what was changed is read
            // back, unless a transaction is open: PostgreSQL refuses every command in it after the error.
            var inTransaction = dbContext.Database.CurrentTransaction is not null;
            foreach (var entry in dbContext.ChangeTracker.Entries().ToList())
            {
                if (entry.State is EntityState.Added or EntityState.Deleted || (entry.State == EntityState.Modified && inTransaction))
                {
                    entry.State = EntityState.Detached;
                }
                else if (entry.State == EntityState.Modified)
                {
                    await entry.ReloadAsync(cancellationToken);
                }
            }

            throw new ForeignKeyConstraintException();
        }
    }
}
