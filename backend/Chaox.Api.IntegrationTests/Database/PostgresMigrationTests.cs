using Chaox.Infrastructure.Database;
using Chaox.Api.IntegrationTests.TestSupport;
using FluentAssertions;
using Jagveer.Platform.Runtime.Database;
using Microsoft.AspNetCore.Builder;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;

namespace Chaox.Api.IntegrationTests.Database;

/// <summary>
/// Applies the real migrations to a throwaway database. Needs <c>CHAOX_TEST_POSTGRES</c>.
/// </summary>
public class PostgresMigrationTests
{
    [PostgresFact]
    public async Task Migrate_CreatesTheDatabaseAndSchema_AndIsIdempotent()
    {
        await using var database = TemporaryDatabase.CreateEmpty();

        await MigrateAsync(database.ConnectionString);
        await MigrateAsync(database.ConnectionString);

        await AssertMigratedSchemaAsync(database);

        await using var context = new ChaoxDbContext(
            new DbContextOptionsBuilder<ChaoxDbContext>().UseNpgsql(database.ConnectionString, ChaoxDbContext.OnPostgres).Options);
        (await context.Database.GetPendingMigrationsAsync()).Should().BeEmpty();
        (await context.Database.GetAppliedMigrationsAsync()).Should().Equal(context.Database.GetMigrations());
        (await database.ScalarAsync($"SELECT count(*) FROM \"{ChaoxDbContext.MigrationsHistoryTable}\""))
            .Should().Be(context.Database.GetMigrations().Count());
    }

    private static async Task AssertMigratedSchemaAsync(TemporaryDatabase database)
    {
        (await database.ScalarAsync("""
            SELECT count(*) FROM information_schema.referential_constraints
            WHERE constraint_schema = 'public' AND constraint_name = 'FK_ComputeReviews_Simulations_SimulationId'
              AND unique_constraint_name = 'PK_Simulations' AND delete_rule = 'CASCADE'
            """)).Should().Be(1, "reviews cannot outlive a deleted simulation");
        (await database.ScalarAsync("""
            SELECT count(*) FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'Sweeps' AND is_nullable = 'YES'
              AND column_name IN ('ApprovedCpuMillicores', 'ApprovedTimeLimitSeconds', 'ApprovedMemoryMb')
              AND data_type = 'integer' AND column_default IS NULL
            """)).Should().Be(3, "a sweep started without a review has no resource ceiling");
        (await database.ScalarAsync("""
            SELECT count(*) FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'SweepDataFiles' AND is_nullable = 'NO'
              AND ((column_name = 'SweepId' AND data_type = 'uuid')
                OR (column_name = 'Name' AND data_type = 'character varying' AND character_maximum_length = 100)
                OR (column_name = 'Size' AND data_type = 'bigint')
                OR (column_name = 'Sha256' AND data_type = 'character' AND character_maximum_length = 64))
            """)).Should().Be(4, "a pinned object needs its parent, name, byte length and hash");
        (await database.ScalarAsync("""
            SELECT count(*) FROM information_schema.referential_constraints
            WHERE constraint_schema = 'public' AND constraint_name = 'FK_SweepDataFiles_Sweeps_SweepId'
              AND unique_constraint_name = 'PK_Sweeps' AND delete_rule = 'CASCADE'
            """)).Should().Be(1, "each sweep owns all its file references");
        (await database.ScalarAsync("""
            SELECT count(*) FROM information_schema.columns
            WHERE table_schema = 'public' AND (
                (table_name = 'Sweeps' AND column_name = 'InputsSha256' AND is_nullable = 'YES'
                 AND character_maximum_length = 64 AND column_default IS NULL)
                OR (table_name = 'Runs' AND column_name = 'PublicationVerified' AND is_nullable = 'NO'
                    AND data_type = 'boolean' AND column_default IS NULL))
            """)).Should().Be(2, "runs stay private until their inputs are verified");
    }

    /// <summary>As the chart's Job does it: with the database's settings and no others.</summary>
    private static async Task MigrateAsync(string connectionString)
    {
        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders();
        builder.Configuration.AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["ConnectionStrings:Database"] = connectionString, ["Database:Migrate"] = "only"
        });
        builder.Services.AddDatabase<ChaoxDbContext>(builder.Configuration, ChaoxDbContext.OnPostgres);
        (await builder.MigrateOnlyAsync()).Should().BeTrue();
    }
}
