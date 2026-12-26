using Chaox.Domain.Users;
using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Users;

internal static class UsersModel
{
    public static void Configure(ModelBuilder modelBuilder)
    {
        modelBuilder.Entity<User>(builder =>
        {
            builder.ToTable("Users");
            builder.HasKey(x => x.Id);
            builder.Property(x => x.Id)
                   .ValueGeneratedNever();
            builder.HasIndex(x => x.Sub).IsUnique();
            builder.Property(x => x.Sub).HasMaxLength(User.MaxSubLength).IsRequired();
            builder.Property(x => x.Name).HasMaxLength(User.MaxNameLength);
        });
    }
}
