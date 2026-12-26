using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Mcp;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.Sweeps;
using Chaox.Api.IntegrationTests.TestSupport;
using FluentAssertions;
using Npgsql;
using Xunit;

namespace Chaox.Api.IntegrationTests.Database;

/// <summary>
/// Sweeps on PostgreSQL (needs <c>CHAOX_TEST_POSTGRES</c>): the migration, one run per index, the scheduler sharing
/// <c>concurrent_cloud_runs</c> under the workspace lock (one slot left free for the person), several schedulers at once
/// (the lease and the unique index), and a cancel racing the scheduler leaving nothing running.
/// </summary>
public class SweepPostgresTests : IAsyncLifetime
{
    private TemporaryDatabase _database = null!;

    public Task InitializeAsync()
    {
        _database = TemporaryDatabase.Create();
        return Task.CompletedTask;
    }

    public async Task DisposeAsync() => await _database.DisposeAsync();

    private ChaoxApiFactory Factory(FakeCloudRunner runner, InMemoryObjectStorage storage, Dictionary<string, string?>? settings = null)
    {
        var all = new Dictionary<string, string?>
        {
            ["ConnectionStrings:Database"] = _database.ConnectionString
        };
        foreach (var (key, value) in settings ?? [])
            all[key] = value;
        return RunsApiTests.Factory(runner, all, storage);
    }

    private static async Task<Guid> SweepAsync(HttpClient client, object body)
    {
        var response = await client.PostAsJsonAsync($"/api/workspaces/{await client.PersonalSlugAsync()}/sweeps", body);
        response.StatusCode.Should().Be(HttpStatusCode.Created);
        return (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
    }

    [PostgresFact]
    public async Task ASweep_RunsToTheEnd_AndItsRunsAreOnePerIndex()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage);
        SweepTestSupport.CompleteRuns(factory, runner, storage);
        var client = factory.CreateClient();

        var id = await SweepAsync(client, new { source = McpTools.Source, axes = new { n = new[] { 1, 2, 3 } }, seeds = 2 });
        var ended = await SweepTestSupport.DriveAsync(factory, client, id);

        ended.GetProperty("status").GetString().Should().Be("completed");
        ended.GetProperty("done").GetInt32().Should().Be(6);
        (await _database.ScalarAsync($"SELECT count(*) FROM \"SweepResults\" WHERE \"SweepId\" = '{id}'")).Should().Be(6);
        (await _database.ScalarAsync($"SELECT count(*) FROM \"Sweeps\" WHERE \"Id\" = '{id}' AND \"ResultsComplete\"")).Should().Be(1);
        (await _database.TextAsync($"SELECT \"ResultsUri\" FROM \"Sweeps\" WHERE \"Id\" = '{id}'")).Should().Be($"s3://chaox/sweeps/{id}/results.csv");

        // The index keeps a sweep from starting the same run twice.
        var twice = async () => await _database.ScalarAsync(
            $"UPDATE \"Runs\" SET \"SweepIndex\" = 0 WHERE \"SweepId\" = '{id}' AND \"SweepIndex\" = 1 RETURNING 1");
        (await twice.Should().ThrowAsync<PostgresException>()).Which.SqlState.Should().Be(PostgresErrorCodes.UniqueViolation);
    }

    [PostgresFact]
    public async Task UnderConcurrentCloudRuns_ASweepLeavesOneSlotFree_SoThePersonCanStillRun()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage);
        factory.Plan = TestClaims.Limited("concurrent_cloud_runs", 3);
        var client = factory.CreateClient();
        var sweep = await SweepAsync(client, new { source = McpTools.Source, axes = new { n = Enumerable.Range(1, 10).ToArray() } });

        await SweepTestSupport.PassAsync(factory);
        await SweepTestSupport.PassAsync(factory);

        runner.Submissions.Should().Be(2, "one of the three slots stays free");
        var simulation = await client.CreateSimulationIdAsync();
        var own = await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch" });
        own.StatusCode.Should().Be(HttpStatusCode.Accepted, "the free slot is the person's");

        // With the person's run going the sweep keeps to one run, so a slot is free again once one of its runs ends.
        var slug = await client.PersonalSlugAsync();
        var list = $"/api/workspaces/{slug}/runs?scratch=true&sweep={sweep}";
        var children = await client.GetIdsAsync(list);
        (await client.GetIdsOneByOneAsync(list)).Should().Equal(children, "the pages follow each other in PostgreSQL's order too");
        var child = children[0];
        var ended = await Callbacks.PostAsync(client, child, new { runId = child, status = "completed", stepsCompleted = 1, durationSeconds = 1 });
        ended.StatusCode.Should().Be(HttpStatusCode.OK, await ended.Content.ReadAsStringAsync());
        await SweepTestSupport.PassAsync(factory);
        runner.Submissions.Should().Be(3, "the person's run, and the sweep's one remaining");
        (await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{sweep}")).GetProperty("running").GetInt32().Should().Be(1);

        // A second sweep in the workspace gets nothing until slots free up; then they share them.
        var second = await SweepAsync(client, new { source = McpTools.Source, axes = new { n = Enumerable.Range(1, 10).ToArray() } });
        var ownId = (await own.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        await client.PostAsync($"/api/runs/{ownId}/cancel", null);
        await SweepTestSupport.PassAsync(factory);
        (await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{sweep}")).GetProperty("running").GetInt32().Should().Be(1);
        (await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{second}")).GetProperty("running").GetInt32().Should().Be(1);
    }

    [PostgresFact]
    public async Task SeveralSchedulersAtOnce_StartEachRunOnce()
    {
        var runner = new FakeCloudRunner();
        await using var factory = Factory(runner, new InMemoryObjectStorage(), new() { ["Runs:Sweeps:MaxConcurrentRuns"] = "5" });
        var client = factory.CreateClient();
        var id = await SweepAsync(client, new { source = McpTools.Source, axes = new { n = Enumerable.Range(1, 10).ToArray() }, seeds = 2 });

        await Task.WhenAll(Enumerable.Range(0, 6).Select(_ => Task.Run(() => SweepTestSupport.PassAsync(factory))));
        await Task.WhenAll(Enumerable.Range(0, 6).Select(_ => Task.Run(() => SweepTestSupport.PassAsync(factory))));

        runner.Submissions.Should().Be(5, "at most Runs:Sweeps:MaxConcurrentRuns, whoever schedules");
        (await _database.ScalarAsync($"SELECT count(DISTINCT \"SweepIndex\") FROM \"Runs\" WHERE \"SweepId\" = '{id}'")).Should().Be(5);
        (await _database.ScalarAsync($"SELECT max(\"SweepIndex\") FROM \"Runs\" WHERE \"SweepId\" = '{id}'")).Should().Be(4);
        (await _database.ScalarAsync($"SELECT count(*) FROM \"Sweeps\" WHERE \"LeaseUntilUtc\" IS NOT NULL")).Should().Be(0, "every lease was given back");
    }

    [PostgresFact]
    public async Task ACancelRacingTheScheduler_LeavesNothingRunning()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage, new() { ["Runs:Sweeps:MaxConcurrentRuns"] = "4" });
        var client = factory.CreateClient();
        var id = await SweepAsync(client, new { source = McpTools.Source, axes = new { n = Enumerable.Range(1, 10).ToArray() }, seeds = 3 });
        // Cancel while the scheduler is in the middle of starting runs.
        var cancelled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var started = 0;
        runner.AfterRunCreated = async _ =>
        {
            if (Interlocked.Increment(ref started) == 2)
            {
                (await factory.CreateClient().PostAsync($"/api/sweeps/{id}/cancel", null)).EnsureSuccessStatusCode();
                cancelled.TrySetResult();
            }
        };

        await SweepTestSupport.PassAsync(factory);
        await cancelled.Task;
        var ended = await SweepTestSupport.DriveAsync(factory, client, id);

        ended.GetProperty("status").GetString().Should().Be("canceled");
        ended.GetProperty("running").GetInt32().Should().Be(0);
        runner.Submitted.Keys.Should().OnlyContain(r => runner.CancelledRuns.Contains(r), "every run the sweep started was stopped");
        (await _database.ScalarAsync($"SELECT count(*) FROM \"Runs\" WHERE \"SweepId\" = '{id}' AND \"Status\" IN ('Queued', 'Running')")).Should().Be(0);
        runner.Submissions.Should().BeLessThan(4, "no run starts once the cancel is in");
    }
}
