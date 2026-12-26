using Chaox.Infrastructure.Database;
using Microsoft.EntityFrameworkCore;
using Npgsql;

namespace Chaox.Api.IntegrationTests.TestSupport;

/// <summary>
/// A database of its own on the <see cref="PostgresFactAttribute"/> server, dropped on dispose. It is a copy of one that
/// was migrated once, which takes a tenth of a second, where the migrations take seconds.
/// </summary>
public sealed class TemporaryDatabase : IAsyncDisposable
{
    private static readonly Lazy<TemporaryDatabase> Migrated = new(() =>
    {
        var database = CreateEmpty();
        using (var context = new ChaoxDbContext(
            new DbContextOptionsBuilder<ChaoxDbContext>().UseNpgsql(database.ConnectionString, ChaoxDbContext.OnPostgres).Options))
            context.Database.Migrate();
        // PostgreSQL copies a database only while nobody is connected to it.
        NpgsqlConnection.ClearPool(new NpgsqlConnection(database.ConnectionString));
        AppDomain.CurrentDomain.ProcessExit += (_, _) => database.Drop();
        return database;
    });

    private readonly string _serverConnectionString;

    private TemporaryDatabase(string serverConnectionString)
    {
        _serverConnectionString = serverConnectionString;
        Name = $"chaox_test_{Guid.NewGuid():N}"[..28];
        ConnectionString = new NpgsqlConnectionStringBuilder(serverConnectionString) { Database = Name }.ConnectionString;
    }

    public string Name { get; }

    public string ConnectionString { get; }

    public static TemporaryDatabase Create()
    {
        var database = CreateEmpty();
        database.Admin($"CREATE DATABASE \"{database.Name}\" TEMPLATE \"{Migrated.Value.Name}\"");
        return database;
    }

    /// <summary>Only a name: the migrations create the database.</summary>
    public static TemporaryDatabase CreateEmpty() =>
        new(PostgresFactAttribute.ServerConnectionString
            ?? throw new InvalidOperationException($"{PostgresFactAttribute.EnvironmentVariable} is not set."));

    public async Task<long> ScalarAsync(string sql)
    {
        await using var connection = new NpgsqlConnection(ConnectionString);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(sql, connection);
        return Convert.ToInt64(await command.ExecuteScalarAsync());
    }

    public async Task<string?> TextAsync(string sql) => (await QueryAsync(sql))?.ToString();

    public async Task<object?> QueryAsync(string sql)
    {
        await using var connection = new NpgsqlConnection(ConnectionString);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(sql, connection);
        return await command.ExecuteScalarAsync();
    }

    /// <summary>The first column of every row, as text (null for NULL).</summary>
    public async Task<List<string?>> ColumnAsync(string sql)
    {
        await using var connection = new NpgsqlConnection(ConnectionString);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(sql, connection);
        await using var reader = await command.ExecuteReaderAsync();
        var values = new List<string?>();
        while (await reader.ReadAsync())
            values.Add(reader.IsDBNull(0) ? null : Convert.ToString(reader.GetValue(0), System.Globalization.CultureInfo.InvariantCulture));
        return values;
    }

    public async Task ExecuteAsync(string sql)
    {
        await using var connection = new NpgsqlConnection(ConnectionString);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(sql, connection);
        await command.ExecuteNonQueryAsync();
    }

    public ValueTask DisposeAsync()
    {
        Drop();
        return ValueTask.CompletedTask;
    }

    private void Drop()
    {
        NpgsqlConnection.ClearPool(new NpgsqlConnection(ConnectionString));
        Admin($"DROP DATABASE IF EXISTS \"{Name}\" WITH (FORCE)");
    }

    private void Admin(string sql)
    {
        using var connection = new NpgsqlConnection(
            new NpgsqlConnectionStringBuilder(_serverConnectionString) { Database = "postgres" }.ConnectionString);
        connection.Open();
        using var command = new NpgsqlCommand(sql, connection);
        command.ExecuteNonQuery();
    }
}
