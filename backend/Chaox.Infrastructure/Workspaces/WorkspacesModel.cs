using Chaox.Domain.Workspaces;
using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Workspaces;

internal static class WorkspacesModel
{
    public static void Configure(ModelBuilder modelBuilder)
    {
        modelBuilder.Entity<Workspace>(builder =>
        {
            builder.ToTable("Workspaces");
            builder.HasKey(x => x.Id);
            builder.Property(x => x.Id).ValueGeneratedNever();
            builder.Property(x => x.ExternalId).HasMaxLength(Workspace.MaxExternalIdLength).IsRequired();
            builder.Property(x => x.Slug).HasMaxLength(WorkspaceSlug.MaxLength).IsRequired();
            builder.Property(x => x.Name).HasMaxLength(Workspace.MaxNameLength).IsRequired();
            builder.Property(x => x.Kind).HasConversion<string>().HasMaxLength(20).IsRequired();
            builder.Property(x => x.CreatedAtUtc).IsRequired();
            builder.Property(x => x.UpdatedAtUtc).IsRequired();
            builder.Property(x => x.Plan).HasColumnType("text");
            // Two members can sign in with different revisions at once: the later save reads again.
            builder.Property(x => x.Revision).IsConcurrencyToken();
            builder.Ignore(x => x.IsPersonal);
            builder.Ignore(x => x.IsDeleted);

            builder.HasIndex(x => x.Slug).IsUnique();
            builder.HasIndex(x => x.ExternalId).IsUnique();
        });

        modelBuilder.Entity<WorkspaceMember>(builder =>
        {
            builder.ToTable("WorkspaceMembers");
            builder.HasKey(x => new { x.WorkspaceId, x.UserId });
            builder.Property(x => x.Role).HasConversion<string>().HasMaxLength(20).IsRequired();
            builder.Property(x => x.JoinedAtUtc).IsRequired();
            builder.HasIndex(x => x.UserId);
            builder.HasOne<Workspace>().WithMany().HasForeignKey(x => x.WorkspaceId).OnDelete(DeleteBehavior.Cascade);
        });

        modelBuilder.Entity<WorkspaceClaimState>(builder =>
        {
            builder.ToTable("WorkspaceClaimStates");
            builder.HasKey(x => x.UserId);
            builder.Property(x => x.UserId).ValueGeneratedNever();
            builder.Property(x => x.ClaimIssuedAtUtc).IsConcurrencyToken();
        });
    }
}
