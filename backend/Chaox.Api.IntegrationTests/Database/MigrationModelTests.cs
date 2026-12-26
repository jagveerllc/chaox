using Chaox.Infrastructure.Database;
using FluentAssertions;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Metadata;
using Xunit;

namespace Chaox.Api.IntegrationTests.Database;

/// <summary>
/// Checks the model and its migrations without a database.
/// </summary>
public class MigrationModelTests
{
    [Fact]
    public void Model_HasNoChangesMissingFromMigrations()
    {
        using var context = CreateDesignTimeContext();

        context.Database.GetMigrations().Should().Contain(m => m.EndsWith("_Initial"));
        context.Database.HasPendingModelChanges().Should().BeFalse(
            "the model changed without a migration; run backend/scripts/add-migration.sh <Name>");
    }

    /// <summary>A new table is something to decide about: what erases it, and what an export says of it.</summary>
    [Fact]
    public void Model_HasTheseTables()
    {
        using var context = CreateDesignTimeContext();

        context.GetService<IDesignTimeModel>().Model.GetRelationalModel().Tables.Select(table => table.Name).Should().BeEquivalentTo(
            "Users", "AgentKeys", "DeletedAccounts", "Workspaces", "WorkspaceMembers", "WorkspaceClaimStates",
            "Simulations", "SimulationVersions", "SimulationDataFiles", "SecretLinks", "Classes", "EndNotices", "Comments", "CommentNotices",
            "ComputeReviews", "Runs", "Sweeps", "SweepDataFiles", "SweepResults",
            "RunLlmUsages", "UsageSettlements", "FeedCursors", "Profiles", "ProfileRelations", "WorkspaceAddresses", "PlanEnds",
            "DownloadUsage");
    }

    internal static ChaoxDbContext CreateDesignTimeContext() =>
        new(new DbContextOptionsBuilder<ChaoxDbContext>().UseNpgsql("Host=none", ChaoxDbContext.OnPostgres).Options);
}
