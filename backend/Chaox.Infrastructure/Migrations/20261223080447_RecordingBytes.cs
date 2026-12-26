using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Chaox.Infrastructure.Migrations
{
    /// <inheritdoc />
    public partial class RecordingBytes : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<long>(
                name: "RecordingBytes",
                table: "Runs",
                type: "bigint",
                nullable: false,
                defaultValue: 0L);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(
                name: "RecordingBytes",
                table: "Runs");
        }
    }
}
