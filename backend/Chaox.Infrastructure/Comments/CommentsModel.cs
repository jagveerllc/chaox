using Chaox.Domain.Comments;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Sweeps;
using Chaox.Domain.Users;
using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Comments;

internal static class CommentsModel
{
    public static void Configure(ModelBuilder modelBuilder)
    {
        // A comment goes with what it is about and with its author's account.
        modelBuilder.Entity<Comment>(builder =>
        {
            builder.HasKey(x => x.Id);
            builder.Property(x => x.Id).ValueGeneratedNever();
            builder.Property(x => x.Text).HasMaxLength(Comment.MaxLength).IsRequired();
            builder.Ignore(x => x.Place);
            builder.HasOne<Simulation>().WithMany().HasForeignKey(x => x.SimulationId).OnDelete(DeleteBehavior.Cascade);
            builder.HasOne<Run>().WithMany().HasForeignKey(x => x.RunId).OnDelete(DeleteBehavior.Cascade);
            builder.HasOne<Sweep>().WithMany().HasForeignKey(x => x.SweepId).OnDelete(DeleteBehavior.Cascade);
            builder.HasOne<User>().WithMany().HasForeignKey(x => x.AuthorUserId).OnDelete(DeleteBehavior.Cascade);
            builder.HasOne<SecretLink>().WithMany().HasForeignKey(x => x.LinkId).OnDelete(DeleteBehavior.SetNull);
            builder.HasIndex(x => new { x.SimulationId, x.CreatedAtUtc });
            builder.HasIndex(x => new { x.RunId, x.CreatedAtUtc });
            builder.HasIndex(x => new { x.SweepId, x.CreatedAtUtc });
            builder.HasIndex(x => new { x.AuthorUserId, x.CreatedAtUtc });
        });

        modelBuilder.Entity<CommentNotice>(builder =>
        {
            builder.HasKey(x => new { x.UserId, x.CommentId });
            builder.HasOne<User>().WithMany().HasForeignKey(x => x.UserId).OnDelete(DeleteBehavior.Cascade);
            builder.HasOne<Comment>().WithMany().HasForeignKey(x => x.CommentId).OnDelete(DeleteBehavior.Cascade);
        });
    }
}
