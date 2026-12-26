using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Chaox.Infrastructure.Migrations
{
    /// <inheritdoc />
    public partial class ReviewDecisionAndUniqueLinks : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<DateTime>(
                name: "DecidedAtUtc",
                table: "ComputeReviews",
                type: "timestamp with time zone",
                nullable: true);

            // Never choose which externally shared link to revoke. If a previous race left duplicates,
            // the operator can disable the unwanted ones in Sharing, then rerun the migration.
            migrationBuilder.Sql("""
                DO $guard$
                BEGIN
                    IF EXISTS (
                        SELECT 1 FROM "SecretLinks" WHERE "ClassId" IS NULL
                        GROUP BY "SimulationId", "RunId", "SweepId" HAVING count(*) > 1
                    ) THEN
                        RAISE EXCEPTION 'Duplicate secret links exist. Review Sharing and follow the upgrade note in docs/self-hosting.md before retrying.';
                    END IF;
                END $guard$;
                """);

            migrationBuilder.CreateIndex(
                name: "IX_SecretLinks_SimulationId_RunId_SweepId",
                table: "SecretLinks",
                columns: new[] { "SimulationId", "RunId", "SweepId" },
                unique: true,
                filter: "\"ClassId\" IS NULL")
                .Annotation("Npgsql:NullsDistinct", false);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "IX_SecretLinks_SimulationId_RunId_SweepId",
                table: "SecretLinks");

            migrationBuilder.DropColumn(
                name: "DecidedAtUtc",
                table: "ComputeReviews");
        }
    }
}
