using Chaox.Domain.Usage;
using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Usage;

internal static class UsageModel
{
    public static void Configure(ModelBuilder modelBuilder)
    {
        modelBuilder.Entity<RunLlmUsage>(builder =>
        {
            builder.ToTable("RunLlmUsages");
            builder.HasKey(x => x.RunId);
            builder.Property(x => x.RunId).ValueGeneratedNever();
            builder.Property(x => x.WorkspaceId).IsRequired();
            builder.Property(x => x.BlocksJson).IsRequired();
            builder.Ignore(x => x.Blocks);
            builder.Ignore(x => x.UsedTokens);
            builder.Ignore(x => x.IsClosed);
            builder.Ignore(x => x.IsCapped);
            // Batches of one run and its settlement change the row at once: every update is conditional on it being
            // unchanged since it was read (PostgreSQL's xmin), as for runs.
            builder.Property<uint>("xmin").IsRowVersion();
            // The status poller extends the reservations of usages that are still open.
            builder.HasIndex(x => x.ReservationRenewedAtUtc)
                .HasDatabaseName("IX_RunLlmUsages_Open")
                .HasFilter("\"ClosedAtUtc\" IS NULL");
        });
    }
}
