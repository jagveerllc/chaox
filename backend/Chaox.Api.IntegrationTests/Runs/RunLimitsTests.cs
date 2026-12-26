using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.TestSupport;
using FluentAssertions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Runs;

/// <summary>
/// Server-run entitlements end to end: the <c>cloud</c> feature,
/// <c>max_run_minutes</c>, <c>concurrent_cloud_runs</c> and <c>run_retention_days</c> come from the access token's
/// <c>workspaces</c> claim (<c>products.chaox</c>). Needs <c>CHAOX_TEST_POSTGRES</c>.
/// </summary>
public class RunLimitsTests : IAsyncLifetime
{
    private const string Source = "import chaox as cx\n\ndef setup(sim):\n    pass\n\ndef step(sim):\n    pass\n";

    private TemporaryDatabase _database = null!;
    private ChaoxApiFactory _factory = null!;
    private readonly FakeCloudRunner _runner = new();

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
                ["Storage:S3:Endpoint"] = "http://127.0.0.1:1",
                ["Runs:Quick:WaitSeconds"] = "0"
            },
            services =>
            {
                RunsApiTests.Replace(services, _runner, new InMemoryObjectStorage());
            });
        return Task.CompletedTask;
    }

    public async Task DisposeAsync()
    {
        await _factory.DisposeAsync();
        await _database.DisposeAsync();
    }

    [PostgresFact]
    public async Task WithoutTheCloudFeature_ServerRunsAre402()
    {
        var client = Client("bob", TestClaims.Plan(["ai"]));
        var simulation = await CreateSimulationAsync(client, "bob");

        var response = await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch" });

        response.StatusCode.Should().Be(HttpStatusCode.PaymentRequired);
        (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be("feature-not-included");
        _runner.Submissions.Should().Be(0);
    }

    [PostgresFact]
    public async Task TheClaimsLimits_ShapeAndLimitServerRuns()
    {
        var client = Client("ada", TestClaims.Plan(null, ("max_run_minutes", 5), ("concurrent_cloud_runs", 1), ("run_retention_days", 7)));
        var simulation = await CreateSimulationAsync(client, "ada");

        // Asking for more than max_run_minutes is refused.
        var tooLong = await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch", timeLimitSeconds = 600 });
        tooLong.StatusCode.Should().Be(HttpStatusCode.PaymentRequired);
        (await tooLong.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("limit").GetString().Should().Be("max_run_minutes");

        // Asking for nothing gets the default (600 s) cut to max_run_minutes, and expires after run_retention_days.
        var first = await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch" });
        first.StatusCode.Should().Be(HttpStatusCode.Accepted);
        var run = await first.Content.ReadFromJsonAsync<JsonElement>();
        run.GetProperty("resources").GetProperty("timeLimitSeconds").GetInt32().Should().Be(300);
        _runner.Submitted.Values.Single().TimeLimitSeconds.Should().Be(300);
        var created = run.GetProperty("createdAtUtc").GetDateTime();
        run.GetProperty("expiresAtUtc").GetDateTime().Should().BeCloseTo(created.AddDays(7), TimeSpan.FromSeconds(5));

        // concurrent_cloud_runs: one at a time.
        var second = await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "quick" });
        second.StatusCode.Should().Be(HttpStatusCode.PaymentRequired);
        (await second.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("limit").GetString().Should().Be("concurrent_cloud_runs");

        (await client.PostAsync($"/api/runs/{run.GetProperty("id").GetGuid()}/cancel", null)).StatusCode.Should().Be(HttpStatusCode.OK);
        (await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "quick" })).StatusCode.Should().Be(HttpStatusCode.Accepted);
    }

    [PostgresFact]
    public async Task AMaxRunMinutesOfZero_RefusesEveryServerRun()
    {
        var client = Client("carl", TestClaims.Limited("max_run_minutes", 0));
        var simulation = await CreateSimulationAsync(client, "carl");

        foreach (var kind in new[] { "batch", "quick" })
        {
            var response = await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind });
            response.StatusCode.Should().Be(HttpStatusCode.PaymentRequired, kind);
            (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("limit").GetString().Should().Be("max_run_minutes");
        }
        _runner.Submissions.Should().Be(0);
    }

    [PostgresFact]
    public async Task AHugeRunRetention_KeepsRuns()
    {
        var client = Client("dee", TestClaims.Limited("run_retention_days", int.MaxValue));
        var simulation = await CreateSimulationAsync(client, "dee");

        var response = await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch" });

        response.StatusCode.Should().Be(HttpStatusCode.Accepted);
        (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("expiresAtUtc").ValueKind.Should().Be(JsonValueKind.Null);
    }

    private HttpClient Client(string name, string plan)
    {
        _factory.Plan = plan;
        return _factory.SignedIn($"user|{name}");
    }

    private static async Task<Guid> CreateSimulationAsync(HttpClient client, string slug)
    {
        var response = await client.PostAsJsonAsync($"/api/workspaces/{slug}/simulations", new { name = "Runs", sourceCode = Source });
        response.StatusCode.Should().Be(HttpStatusCode.Created);
        return (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
    }
}
