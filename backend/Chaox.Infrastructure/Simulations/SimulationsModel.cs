using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Sweeps;
using Microsoft.EntityFrameworkCore;

namespace Chaox.Infrastructure.Simulations;

internal static class SimulationsModel
{
    public static void Configure(ModelBuilder modelBuilder)
    {
        modelBuilder.Entity<ComputeReview>(builder =>
        {
            builder.HasKey(x => x.Id);
            builder.Property(x => x.Id).ValueGeneratedNever();
            builder.HasIndex(x => x.ExpiresAtUtc);
            builder.Property(x => x.Status).IsConcurrencyToken()
                .HasConversion(status => ComputeReview.Wire(status), value => ComputeReview.ParseWire(value));
            builder.HasOne<Simulation>().WithMany().HasForeignKey(x => x.SimulationId).OnDelete(DeleteBehavior.Cascade);
        });

        modelBuilder.Entity<Simulation>(builder =>
        {
            builder.ToTable("Simulations");
            builder.HasKey(x => x.Id);
            builder.Property(x => x.Id).ValueGeneratedNever();

            builder.Property(x => x.WorkspaceId)
                .IsRequired();

            builder.Property(x => x.CreatedByUserId)
                .IsRequired();

            builder.Property(x => x.Name)
                .HasMaxLength(200)
                .IsRequired();

            builder.Property(x => x.Description)
                .HasMaxLength(1000);

            builder.Property(x => x.GitHubUrl)
                .HasMaxLength(GitHubLink.MaxLength);

            builder.Property(x => x.DefaultRunSettings)
                .HasMaxLength(50_000);

            builder.Property(x => x.CreatedAtUtc)
                .IsRequired();

            builder.Property(x => x.IsPublic)
                .IsRequired()
                .HasDefaultValue(true);

            // Its thumbnail (a PNG object simulations/{id}/thumbnail/{sha256}), when it has one.
            builder.Property(x => x.ThumbnailSha256)
                .HasMaxLength(SimulationDataFile.Sha256Length)
                .IsFixedLength();
            builder.Property(x => x.ThumbnailUpdatedAtUtc);

            // Deleted ones are out of every query that doesn't ask for them (IgnoreQueryFilters).
            builder.HasQueryFilter(x => x.EraseAtUtc == null);
            builder.HasIndex(x => x.EraseAtUtc)
                .HasFilter("\"EraseAtUtc\" IS NOT NULL");

            builder.HasIndex(x => x.WorkspaceId);
            builder.HasIndex(x => x.CreatedByUserId);
            // The public gallery, newest first, reads only public simulations.
            builder.HasIndex(x => x.CreatedAtUtc)
                .HasDatabaseName("IX_Simulations_Gallery")
                .HasFilter("\"IsPublic\"");
            // A simulation's forks (counted on its page and the gallery's cards).
            builder.HasIndex(x => x.ForkedFromId)
                .HasFilter("\"ForkedFromId\" IS NOT NULL");
        });

        modelBuilder.Entity<SimulationVersion>(builder =>
        {
            builder.ToTable("SimulationVersions");
            builder.HasKey(x => x.Id);
            builder.Property(x => x.Id).ValueGeneratedNever();

            builder.Property(x => x.SimulationId)
                .IsRequired();

            builder.Property(x => x.VersionNumber)
                .IsRequired();

            // Columns of the same table that a query reads only when it asks for them.
            builder.Ignore(x => x.SourceCode);
            builder.Ignore(x => x.ParamsSchemaJson);
            builder.HasOne(x => x.Code).WithOne().HasForeignKey<VersionCode>(x => x.Id).IsRequired();
            builder.Navigation(x => x.Code).IsRequired();

            builder.Property(x => x.RuntimeVersion)
                .HasMaxLength(Run.MaxRuntimeVersionLength);

            // What the publisher said about the version, plain text (null on the editable one).
            builder.Property(x => x.Notes)
                .HasMaxLength(SimulationVersion.MaxNotesLength);

            // The supported packages the source imports, space-separated (what the gallery filters by).
            builder.Property(x => x.Packages)
                .HasMaxLength(100)
                .IsRequired()
                .HasDefaultValue(string.Empty);

            builder.Property(x => x.IsLocked)
                .HasColumnName("IsFrozen")
                .IsRequired();

            builder.Property(x => x.CreatedAtUtc)
                .IsRequired();

            builder.Property(x => x.LastUpdatedAtUtc)
                .IsRequired();

            builder.HasIndex(x => new { x.SimulationId, x.VersionNumber })
                .IsUnique();

            // The version's data files (C16): its manifest, a row per name; the bytes are objects in storage.
            builder.OwnsMany(x => x.DataFiles, files =>
            {
                files.ToTable("SimulationDataFiles");
                files.WithOwner().HasForeignKey("SimulationVersionId");
                files.HasKey("SimulationVersionId", nameof(SimulationDataFile.Name));
                files.Property(f => f.Name).HasMaxLength(SimulationDataFile.MaxNameLength).IsRequired();
                files.Property(f => f.Size).IsRequired();
                files.Property(f => f.Sha256).HasMaxLength(SimulationDataFile.Sha256Length).IsFixedLength().IsRequired();
                files.Property(f => f.UploadedAtUtc).IsRequired();
            });
            builder.Navigation(x => x.DataFiles).UsePropertyAccessMode(PropertyAccessMode.Field);
        });

        modelBuilder.Entity<VersionCode>(builder =>
        {
            builder.ToTable("SimulationVersions");
            builder.HasKey(x => x.Id);
            builder.Property(x => x.Id).ValueGeneratedNever();
            builder.Property(x => x.Source).HasColumnName("SourceCode").IsRequired();
            // JSON kept as text, so key order (the parameters' order) is what the client saw. Size-checked on the way in.
            builder.Property(x => x.ParamsSchemaJson);
        });

        modelBuilder.Entity<Run>(builder =>
        {
            builder.ToTable("Runs");
            builder.HasKey(x => x.Id);
            builder.Property(x => x.Id).ValueGeneratedNever();

            builder.Property(x => x.WorkspaceId).IsRequired();
            builder.Property(x => x.CreatedByUserId).IsRequired();
            // Null for scratch runs (code run in a workspace without a simulation). A simulation's runs can't outlive it:
            // deleting one that still has a run fails, and so does adding a run to one that is gone (BILL F1: a run started
            // while its simulation was being deleted was deleted with it, still running and unsettled).
            builder.Property(x => x.SimulationId);
            builder.HasOne<Simulation>().WithMany().HasForeignKey(x => x.SimulationId).OnDelete(DeleteBehavior.Restrict);
            builder.Property(x => x.SimulationVersionId);
            // The sweep that started the run, and its place in it (C15); null for every other run.
            builder.Property(x => x.SweepId);
            builder.Property(x => x.SweepIndex);

            builder.Property(x => x.Kind).HasConversion<string>().HasMaxLength(16).IsRequired();
            builder.Property(x => x.Origin).HasConversion<string>().HasMaxLength(16).IsRequired();
            builder.Property(x => x.Status).HasConversion<string>().HasMaxLength(16).IsRequired();
            // What the workspace's members call the run and their note on it; null until someone writes one.
            builder.Property(x => x.Name).HasMaxLength(Run.MaxNameLength);
            builder.Property(x => x.Note).HasMaxLength(Run.MaxNoteLength);

            builder.Property(x => x.CodeSha256).HasMaxLength(Run.CodeSha256Length).IsFixedLength().IsRequired();
            // JSON columns are text (key order kept, as in the user's summary); the application caps their size.
            builder.Property(x => x.ParamsJson).IsRequired();
            builder.Property(x => x.ChangesJson);
            builder.Property(x => x.LlmTokenLimit);
            builder.Property(x => x.Seed).IsRequired();
            builder.Property(x => x.Steps);
            builder.Property(x => x.Dt);
            builder.Property(x => x.RecordEvery);

            builder.Property(x => x.CpuMillicores).IsRequired();
            builder.Property(x => x.MemoryMb).IsRequired();
            builder.Property(x => x.TimeLimitSeconds).IsRequired();

            builder.Property(x => x.StepsCompleted).IsRequired();
            builder.Property(x => x.OutputUri).HasMaxLength(512);
            builder.Property(x => x.SummaryJson);
            builder.Property(x => x.ErrorJson);
            builder.Property(x => x.RuntimeVersion).HasMaxLength(Run.MaxRuntimeVersionLength);

            builder.Property(x => x.CreatedAtUtc).IsRequired();
            builder.Property(x => x.SubmittedAtUtc);
            builder.Property(x => x.StartedAtUtc);
            builder.Property(x => x.CompletedAtUtc);
            builder.Property(x => x.DurationSeconds);
            builder.Property(x => x.ExpiresAtUtc);

            // Usage (docs/workspaces.md): the reservation held while the run is active, and the durable settlement marker.
            builder.Property(x => x.UsageReservationId).HasMaxLength(200);
            builder.Property(x => x.UsageReservationRenewedAtUtc);
            builder.Property(x => x.UsageReservationExtendRefusedAtUtc);
            builder.Property(x => x.UsageQuantity);
            builder.Property(x => x.UsageCpuMillicores);
            builder.Property(x => x.UsageSeconds);
            builder.Property(x => x.UsageSettledAtUtc);
            builder.Ignore(x => x.NeedsUsageSettlement);
            builder.Ignore(x => x.IsServerRun);
            builder.Ignore(x => x.IsScratch);
            builder.Ignore(x => x.RanSavedCode);
            builder.Ignore(x => x.IsChargedEnd);

            // Optimistic concurrency: the submitter, callbacks, the status poller, a quick run's wait and cancels all
            // change runs, so every update is conditional on the row being unchanged since it was read (PostgreSQL's
            // xmin system column).
            builder.Property<uint>("xmin").IsRowVersion();

            // A simulation's runs, newest first. The lists leave sweeps' runs out (SweepId IS NULL), and IS NULL doesn't
            // fix a column for ordering the way = does, so those lists have partial indexes of their own: a list never reads
            // through a big sweep's runs to find the others (audit round 2, B6). One sweep's runs (SweepId = @id) and the
            // simulation's foreign key use the full one.
            builder.HasIndex(x => new { x.SimulationId, x.SweepId, x.CreatedAtUtc });
            builder.HasIndex(x => new { x.SimulationId, x.CreatedAtUtc }, "IX_Runs_Simulation_NoSweep")
                .HasFilter("\"SweepId\" IS NULL");
            // A workspace's runs (scratch runs among them), newest first, likewise.
            builder.HasIndex(x => new { x.WorkspaceId, x.SweepId, x.CreatedAtUtc });
            builder.HasIndex(x => new { x.WorkspaceId, x.CreatedAtUtc }, "IX_Runs_Workspace_NoSweep")
                .HasFilter("\"SweepId\" IS NULL");
            builder.HasIndex(x => x.CreatedByUserId);
            // The poller reads runs that haven't ended; concurrent_cloud_runs counts them per workspace.
            builder.HasIndex(x => new { x.Status, x.CreatedAtUtc });
            // The poller's settlement retry reads only ended runs whose usage isn't settled.
            builder.HasIndex(x => x.CompletedAtUtc)
                .HasDatabaseName("IX_Runs_UsageUnsettled")
                .HasFilter("\"UsageSettledAtUtc\" IS NULL");
            // Input release retries only scan ended standalone runs still holding hashes.
            builder.HasIndex(x => new { x.CompletedAtUtc, x.Id })
                .HasDatabaseName("IX_Runs_InputRelease")
                .HasFilter("\"CompletedAtUtc\" IS NOT NULL AND cardinality(\"InputHashes\") > 0");
            // The retention sweeper reads runs past their expiry.
            builder.HasIndex(x => x.ExpiresAtUtc)
                .HasDatabaseName("IX_Runs_Expiry")
                .HasFilter("\"ExpiresAtUtc\" IS NOT NULL");
        });

        modelBuilder.Entity<Run>()
            // A sweep's runs, by index; one run per index, so a sweep never starts the same run twice.
            .HasIndex(x => new { x.SweepId, x.SweepIndex })
            .IsUnique()
            .HasDatabaseName("IX_Runs_Sweep")
            .HasFilter("\"SweepId\" IS NOT NULL");

        modelBuilder.Entity<Sweep>(builder =>
        {
            builder.ToTable("Sweeps");
            builder.HasKey(x => x.Id);
            builder.Property(x => x.Id).ValueGeneratedNever();

            builder.Property(x => x.WorkspaceId).IsRequired();
            builder.Property(x => x.CreatedByUserId).IsRequired();
            // Null for scratch sweeps.
            builder.Property(x => x.SimulationId);
            builder.Property(x => x.SimulationVersionId);
            builder.Property(x => x.Origin).HasConversion<string>().HasMaxLength(16).IsRequired();
            builder.Property(x => x.Kind).HasConversion<string>().HasMaxLength(16).IsRequired();
            builder.Property(x => x.Status).HasConversion<string>().HasMaxLength(16).IsRequired();
            // The code every run of the sweep runs (at most 256 KiB, checked on the way in).
            builder.Property(x => x.Source).IsRequired();
            builder.Property(x => x.CodeSha256).HasMaxLength(Run.CodeSha256Length).IsFixedLength().IsRequired();
            // JSON as text, key order kept; the application caps its size.
            builder.Property(x => x.SpecJson).IsRequired();
            builder.Property(x => x.Total).IsRequired();
            builder.Property(x => x.Done).IsRequired();
            builder.Property(x => x.Failed).IsRequired();
            builder.Property(x => x.ErrorJson);
            builder.Property(x => x.CreatedAtUtc).IsRequired();
            builder.Property(x => x.StartedAtUtc);
            builder.Property(x => x.CompletedAtUtc);
            builder.Property(x => x.ExpiresAtUtc);
            builder.Property(x => x.ResultsUri).HasMaxLength(512);
            builder.Property(x => x.ResultsWrittenAtUtc);
            builder.Property(x => x.ResultsDirty).IsRequired();
            builder.Property(x => x.ResultsComplete).IsRequired();
            builder.Property(x => x.LeaseUntilUtc);
            builder.Property(x => x.NextIndex).IsRequired();
            builder.Ignore(x => x.IsScratch);
            builder.Ignore(x => x.RanSavedCode);

            // The scheduler and a person's cancel both change sweeps (PostgreSQL's xmin, as for runs).
            builder.Property<uint>("xmin").IsRowVersion();

            builder.Property(x => x.InputsSha256).HasMaxLength(SimulationDataFile.Sha256Length).IsFixedLength();
            builder.OwnsMany(x => x.DataFiles, files =>
            {
                files.ToTable("SweepDataFiles");
                files.WithOwner().HasForeignKey("SweepId");
                files.HasKey("SweepId", nameof(SweepDataFile.Name));
                files.Property(f => f.Name).HasMaxLength(SimulationDataFile.MaxNameLength).IsRequired();
                files.Property(f => f.Size).IsRequired();
                files.Property(f => f.Sha256).HasMaxLength(SimulationDataFile.Sha256Length).IsFixedLength().IsRequired();
                files.HasIndex(f => f.Sha256);
            });
            builder.Navigation(x => x.DataFiles).UsePropertyAccessMode(PropertyAccessMode.Field);

            builder.HasIndex(x => new { x.SimulationId, x.CreatedAtUtc });
            builder.HasIndex(x => new { x.WorkspaceId, x.CreatedAtUtc });
            // The scheduler reads the sweeps it isn't done with.
            builder.HasIndex(x => x.CreatedAtUtc)
                .HasDatabaseName("IX_Sweeps_Pending")
                .HasFilter("\"ResultsComplete\" = FALSE");
            builder.HasIndex(x => x.ExpiresAtUtc)
                .HasDatabaseName("IX_Sweeps_Expiry")
                .HasFilter("\"ExpiresAtUtc\" IS NOT NULL");
        });

        modelBuilder.Entity<SweepResult>(builder =>
        {
            builder.ToTable("SweepResults");
            builder.HasKey(x => new { x.SweepId, x.Index });
            builder.Property(x => x.RunId).IsRequired();
            builder.Property(x => x.Status).HasConversion<string>().HasMaxLength(16).IsRequired();
            builder.Property(x => x.ValuesJson).IsRequired();
            builder.Property(x => x.RecordedAtUtc).IsRequired();
            builder.Ignore(x => x.HasResult);
        });

        // A class goes with the simulation it hands out, and takes its links to the copies along.
        modelBuilder.Entity<SimulationClass>(builder =>
        {
            builder.ToTable("Classes");
            builder.HasKey(x => x.Id);
            builder.Property(x => x.Id).ValueGeneratedNever();
            builder.Property(x => x.Name).HasMaxLength(SimulationClass.MaxNameLength).IsRequired();
            builder.HasOne<Simulation>().WithMany().HasForeignKey(x => x.SimulationId).OnDelete(DeleteBehavior.Cascade);
        });

        // A link goes with what it opens.
        modelBuilder.Entity<SecretLink>(builder =>
        {
            builder.HasIndex(x => x.SimulationId);   // Includes links to class copies.
            builder.HasIndex(x => new { x.SimulationId, x.RunId, x.SweepId })
                .IsUnique().AreNullsDistinct(false).HasFilter("\"ClassId\" IS NULL");
            builder.HasKey(x => x.Id);
            builder.Property(x => x.Id).ValueGeneratedNever();
            builder.HasOne<Simulation>().WithMany().HasForeignKey(x => x.SimulationId).OnDelete(DeleteBehavior.Cascade);
            builder.HasOne<Run>().WithMany().HasForeignKey(x => x.RunId).OnDelete(DeleteBehavior.Cascade);
            builder.HasOne<Sweep>().WithMany().HasForeignKey(x => x.SweepId).OnDelete(DeleteBehavior.Cascade);
            builder.HasOne<SimulationClass>().WithMany().HasForeignKey(x => x.ClassId).OnDelete(DeleteBehavior.Cascade);
        });

        // One for each person and run or sweep. It goes with what it is about.
        modelBuilder.Entity<EndNotice>(builder =>
        {
            builder.HasKey(x => x.Id);
            builder.Property(x => x.Id).ValueGeneratedNever();
            builder.HasOne<Run>().WithMany().HasForeignKey(x => x.RunId).OnDelete(DeleteBehavior.Cascade);
            builder.HasOne<Sweep>().WithMany().HasForeignKey(x => x.SweepId).OnDelete(DeleteBehavior.Cascade);
            builder.HasIndex(x => new { x.RunId, x.UserId }).IsUnique();
            builder.HasIndex(x => new { x.SweepId, x.UserId }).IsUnique();
        });
    }
}
