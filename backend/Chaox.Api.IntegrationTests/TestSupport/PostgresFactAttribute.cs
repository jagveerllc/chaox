using Xunit;

namespace Chaox.Api.IntegrationTests.TestSupport;

/// <summary>
/// A test that needs a PostgreSQL server, as every test of the API does. Skipped unless <c>CHAOX_TEST_POSTGRES</c> holds a connection
/// string for a user that may create databases, for example
/// <c>Host=localhost;Port=5432;Username=postgres;Password=postgres</c>.
/// </summary>
public sealed class PostgresFactAttribute : FactAttribute
{
    public const string EnvironmentVariable = "CHAOX_TEST_POSTGRES";

    public PostgresFactAttribute()
    {
        if (string.IsNullOrWhiteSpace(ServerConnectionString))
            Skip = $"Set {EnvironmentVariable} to a PostgreSQL connection string to run this test.";
    }

    public static string? ServerConnectionString => Environment.GetEnvironmentVariable(EnvironmentVariable);
}

/// <summary>A theory that needs a PostgreSQL server, like <see cref="PostgresFactAttribute"/>.</summary>
public sealed class PostgresTheoryAttribute : TheoryAttribute
{
    public PostgresTheoryAttribute()
    {
        if (string.IsNullOrWhiteSpace(PostgresFactAttribute.ServerConnectionString))
            Skip = $"Set {PostgresFactAttribute.EnvironmentVariable} to a PostgreSQL connection string to run this test.";
    }
}
