using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Chaox.Infrastructure.Migrations
{
    /// <inheritdoc />
    public partial class RunLlmTokenLimit : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<long>(
                name: "LlmTokenLimit",
                table: "Runs",
                type: "bigint",
                nullable: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(
                name: "LlmTokenLimit",
                table: "Runs");
        }
    }
}
