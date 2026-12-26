using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Infrastructure.Database;
using FluentAssertions;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Mcp;

/// <summary>
/// The agent surface on PostgreSQL in token mode (the hosted service's shape; needs <c>CHAOX_TEST_POSTGRES</c>): an
/// access token carries no <c>workspaces</c> claim, so it acts in the workspaces stored from the person's last sign-in
/// and follows what the next claim changes; the queries the tools use (search, workspace runs) and the migrations
/// for tokens and scratch runs.
/// </summary>
public class McpPostgresTests : IAsyncLifetime
{
    private TemporaryDatabase _database = null!;
    private ChaoxApiFactory _factory = null!;
    private readonly FakeCloudRunner _runner = new();
    private readonly InMemoryObjectStorage _storage = new();

    public Task InitializeAsync()
    {
        _database = TemporaryDatabase.Create();
        _factory = new ChaoxApiFactory(
            new Dictionary<string, string?>
            {
                ["ConnectionStrings:Database"] = _database.ConnectionString,
                ["CloudRunner:BaseUrl"] = "http://cloudrunner.test",
                ["Storage:Provider"] = "s3",
                ["Storage:Bucket"] = "chaox",
                ["Storage:S3:Endpoint"] = "http://127.0.0.1:1"
            },
            services =>
            {
                RunsApiTests.Replace(services, _runner, _storage);
            });
        McpTools.CompleteRuns(_factory, _runner, _storage);
        return Task.CompletedTask;
    }

    public async Task DisposeAsync()
    {
        await _factory.DisposeAsync();
        await _database.DisposeAsync();
    }

    [PostgresFact]
    public async Task AKey_UsesTheStoredMemberships()
    {
        var ada = SignedIn("ada", Claim("ada", "lab", "member"));
        var token = await ApiKeyTests.MakeKeyAsync(ada, ["read", "run", "write"], null, "lab");
        var mcp = Mcp(token);

        var saved = await mcp.StructuredAsync("save_simulation", new { code = McpTools.Source, name = "Queue model", workspace = "lab" });
        var run = await mcp.StructuredAsync("run_simulation", new { code = McpTools.Source, workspace = "lab" });
        var implicitWorkspace = await mcp.StructuredAsync("list_simulations");
        var lab = await mcp.StructuredAsync("list_simulations", new { workspace = "lab", query = "queue" });
        var labRuns = await ada.GetItemsAsync("/api/workspaces/lab/runs?scratch=true");

        run["status"]!.GetValue<string>().Should().Be("completed");
        run["simulation_id"].Should().BeNull();
        implicitWorkspace["simulations"]!.AsArray().Single()!["id"]!.GetValue<string>().Should().Be(saved["simulation_id"]!.GetValue<string>());
        lab["simulations"]!.AsArray().Single()!["id"]!.GetValue<string>().Should().Be(saved["simulation_id"]!.GetValue<string>());
        labRuns.EnumerateArray().Single().GetProperty("origin").GetString().Should().Be("mcp");
        // The token itself reads the API with the same memberships, never "account not ready".
        (await ApiKeyTests.KeyClient(_factory, token).GetAsync("/api/workspaces/lab/simulations")).StatusCode.Should().Be(HttpStatusCode.OK);

        // The next sign-in's claim no longer has the team: the token loses it too.
        (await SignedIn("ada", Claim("ada"), DateTime.UtcNow.AddSeconds(2)).GetAsync("/api/workspaces")).EnsureSuccessStatusCode();
        (await ApiKeyTests.KeyClient(_factory, token).GetAsync("/api/workspaces")).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        using var refused = await mcp.PostAsync(new System.Text.Json.Nodes.JsonObject { ["jsonrpc"] = "2.0", ["id"] = 1, ["method"] = "tools/list" });
        refused.StatusCode.Should().Be(HttpStatusCode.Unauthorized);
    }

    [PostgresFact]
    public async Task Search_MatchesEveryWord_InNameOrDescription_NewestFirst()
    {
        var cyd = SignedIn("cyd", Claim("cyd"));
        var mcp = Mcp(await ApiKeyTests.MakeKeyAsync(cyd, "read", "write"));
        await mcp.StructuredAsync("save_simulation", new { code = McpTools.Source, name = "Bank queue", description = "M/M/c with SimPy" });
        await mcp.StructuredAsync("save_simulation", new { code = McpTools.Source, name = "Boids 100% flocking", description = "Reynolds" });
        await mcp.StructuredAsync("save_simulation", new { code = McpTools.Source, name = "Supermarket QUEUE" });

        async Task<string[]> NamesAsync(string? query) =>
            (await mcp.StructuredAsync("list_simulations", query is null ? new { } : new { query }))["simulations"]!.AsArray()
            .Select(s => s!["name"]!.GetValue<string>()).ToArray();

        (await NamesAsync(null)).Should().Equal("Supermarket QUEUE", "Boids 100% flocking", "Bank queue");
        (await NamesAsync("queue")).Should().Equal("Supermarket QUEUE", "Bank queue");
        (await NamesAsync("queue simpy")).Should().Equal("Bank queue");
        (await NamesAsync("100%")).Should().Equal("Boids 100% flocking");
        (await NamesAsync("_")).Should().BeEmpty("LIKE wildcards are matched literally");
        (await mcp.StructuredAsync("list_simulations", new { scope = "public" }))["simulations"]!.AsArray().Should().BeEmpty();
    }

    [PostgresFact]
    public async Task AKeysUseAndScratchRuns_AreStored()
    {
        var dee = SignedIn("dee", Claim("dee"));
        var token = await ApiKeyTests.MakeKeyAsync(dee, "read", "run");
        var run = await Mcp(token).StructuredAsync("run_simulation", new { code = McpTools.Source });

        (await _database.ScalarAsync("""SELECT count(*) FROM "AgentKeys" WHERE "LastUsedAt" IS NOT NULL""")).Should().Be(1);
        (await _database.ScalarAsync($"""SELECT count(*) FROM "Runs" WHERE "Id" = '{run["run_id"]}' AND "SimulationId" IS NULL AND "Origin" = 'Mcp'""")).Should().Be(1);
        (await dee.DeleteAsync($"/api/runs/{run["run_id"]}")).StatusCode.Should().Be(HttpStatusCode.NoContent);
    }

    [PostgresFact]
    public async Task AKey_StopsWorking_WhereItsPersonWasRemoved_WithoutThemSigningInAgain()
    {
        var eve = SignedIn("eve", Claim("eve", "lab", "member"));
        (await eve.GetAsync("/api/workspaces")).EnsureSuccessStatusCode();
        var token = await ApiKeyTests.MakeKeyAsync(eve, ["read"], null, "lab");
        (await ApiKeyTests.KeyClient(_factory, token).GetAsync("/api/workspaces/lab/simulations")).StatusCode.Should().Be(HttpStatusCode.OK);

        // Accounts removes them from the Team. The key asks Accounts again after at most ten minutes.
        await _database.ExecuteAsync("""UPDATE "AgentKeys" SET "CreatedAt" = "CreatedAt" - interval '10 minutes'""");
        _factory.Accounts.Remember(OidcTestTokens.Token("user|eve", Claim("eve")));
        ((MemoryCache)_factory.Services.GetRequiredService<IMemoryCache>()).Clear();

        (await ApiKeyTests.KeyClient(_factory, token).GetAsync("/api/workspaces/lab/simulations"))
            .StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await _database.ScalarAsync("""SELECT count(*) FROM "AgentKeys" """)).Should().Be(0);
        (await ApiKeyTests.KeyClient(_factory, token).GetAsync("/api/workspaces/lab/simulations"))
            .StatusCode.Should().Be(HttpStatusCode.Unauthorized);
    }

    private HttpClient SignedIn(string name, string claim, DateTime? issuedAt = null) =>
        OidcTestTokens.Client(_factory, OidcTestTokens.Token($"user|{name}", claim, issuedAt, name: name));

    private McpRpc Mcp(string token) => new(ApiKeyTests.KeyClient(_factory, token));

    /// <summary>A person's Personal workspace and, optionally, a Team with a role.</summary>
    private static string Claim(string name, string? teamSlug = null, string? role = null) =>
        TestClaims.Workspaces(name, null, teamSlug is null ? [] : [TestClaims.Team(role!, teamSlug)]);
}
