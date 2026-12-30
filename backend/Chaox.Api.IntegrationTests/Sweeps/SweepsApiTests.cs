using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Chaox.Application.Common;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.IntegrationTests.Mcp;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Sweeps;
using Chaox.Application.Tests.TestSupport;
using Chaox.Application.Usage;
using Chaox.Domain.Runs;
using Chaox.Domain.Sweeps;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Runs;
using Chaox.Infrastructure.Simulations;
using Chaox.Infrastructure.Sweeps;
using FluentAssertions;
using Jagveer.Platform.Runtime.Accounts;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Sweeps;

/// <summary>
/// Sweeps through the API (C15): created from a spec checked against the simulation's parameters, run by the scheduler
/// as ordinary server runs (metered, limited, kept like runs), their results as JSON and CSV, cancel and delete with
/// their runs, and access exactly as for runs.
/// </summary>
public class SweepsApiTests
{
    private static ChaoxApiFactory Factory(
        FakeCloudRunner runner, InMemoryObjectStorage storage, Dictionary<string, string?>? settings = null, Action<IServiceCollection>? services = null)
    {
        var all = new Dictionary<string, string?>
        {
            ["CloudRunner:BaseUrl"] = "http://cloudrunner.test",
            ["Storage:Provider"] = "s3",
            ["Storage:Bucket"] = "chaox",
            ["Storage:S3:Endpoint"] = "http://127.0.0.1:1"
        };
        foreach (var (key, value) in settings ?? [])
            all[key] = value;
        return new ChaoxApiFactory(all, s =>
        {
            RunsApiTests.Replace(s, runner, storage);
            services?.Invoke(s);
        });
    }

    [PostgresFact]
    public async Task ASweep_RunsEveryPointWithEverySeed_AndAggregatesThem()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage);
        factory.Plan = TestClaims.Limited("run_retention_days", 7);
        SweepTestSupport.CompleteRuns(factory, runner, storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        var response = await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps", new
        {
            axes = new { n = new[] { 5, 10 }, bounce = new { from = 0.2, to = 0.4, count = 2 } },
            seeds = 2,
            steps = 10,
            metrics = new[] { "level" }
        });

        response.StatusCode.Should().Be(HttpStatusCode.Created);
        var created = await response.Content.ReadFromJsonAsync<JsonElement>();
        var id = created.GetProperty("id").GetGuid();
        response.Headers.Location!.ToString().Should().Be($"/api/sweeps/{id}");
        created.GetProperty("status").GetString().Should().Be("queued");
        created.GetProperty("total").GetInt32().Should().Be(8);
        created.GetProperty("origin").GetString().Should().Be("web");
        created.GetProperty("kind").GetString().Should().Be("quick");
        created.GetProperty("simulationVersionId").ValueKind.Should().NotBe(JsonValueKind.Null, "it sweeps the saved code");
        created.GetProperty("spec").GetRawText().Should().Be(
            """{"axes":{"n":[5,10],"bounce":[0.2,0.4]},"mode":"grid","seeds":[1,2],"params":{},"steps":10,"kind":"quick","metrics":["level"],"points":4}""");
        created.GetProperty("expiresAtUtc").GetDateTime().Should().BeCloseTo(DateTime.UtcNow.AddDays(7), TimeSpan.FromMinutes(1));
        runner.Submissions.Should().Be(0, "the scheduler starts the runs");

        var ended = await SweepTestSupport.DriveAsync(factory, client, id);

        ended.GetProperty("status").GetString().Should().Be("completed");
        (ended.GetProperty("done").GetInt32(), ended.GetProperty("failed").GetInt32()).Should().Be((8, 0));
        ended.GetProperty("startedAtUtc").ValueKind.Should().Be(JsonValueKind.String);
        ended.GetProperty("completedAtUtc").ValueKind.Should().Be(JsonValueKind.String);
        runner.Submissions.Should().Be(8);
        runner.Submitted.Values.Select(s => (s.ParamsJson, s.Seed)).Should().BeEquivalentTo(new[]
        {
            ("""{"n":5,"bounce":0.2}""", 1L), ("""{"n":5,"bounce":0.4}""", 1L), ("""{"n":10,"bounce":0.2}""", 1L), ("""{"n":10,"bounce":0.4}""", 1L),
            ("""{"n":5,"bounce":0.2}""", 2L), ("""{"n":5,"bounce":0.4}""", 2L), ("""{"n":10,"bounce":0.2}""", 2L), ("""{"n":10,"bounce":0.4}""", 2L)
        });
        runner.Submitted.Values.Should().AllSatisfy(s => s.Steps.Should().Be(10));

        // One row per run, with its run id; the values are the summary's and each metric's last.
        var rows = (await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{id}/results?format=json&aggregate=run")).GetProperty("rows");
        rows.GetArrayLength().Should().Be(8);
        var row = rows[4];
        row.GetProperty("point").GetInt32().Should().Be(0);
        row.GetProperty("seed").GetInt64().Should().Be(2);
        row.GetProperty("status").GetString().Should().Be("completed");
        row.GetProperty("horizon").GetProperty("stepsCompleted").GetInt32().Should().Be(10);
        row.GetProperty("eligibility").GetString().Should().Be("common");
        row.GetProperty("params").GetRawText().Should().Be("""{"n":5,"bounce":0.2}""");
        row.GetProperty("values").GetRawText().Should().Be("""{"level":10,"summary.final":7}""");
        var runId = row.GetProperty("runId").GetGuid();
        var child = await client.GetFromJsonAsync<JsonElement>($"/api/runs/{runId}");
        child.GetProperty("seed").GetInt64().Should().Be(2);
        child.GetProperty("sweepId").GetGuid().Should().Be(id);
        (await client.GetItemsAsync($"/api/simulations/{simulation}/runs?sweep={id}&limit=100")).EnumerateArray()
            .Should().HaveCount(8).And.AllSatisfy(r => r.GetProperty("sweepId").GetGuid().Should().Be(id));

        // Per point, the stats over the seeds.
        var points = await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{id}/results?aggregate=point");
        points.GetProperty("columns").EnumerateArray().Select(c => c.GetString()).Should().Equal("level", "summary.final");
        var point = points.GetProperty("points")[2];
        point.GetProperty("params").GetRawText().Should().Be("""{"n":10,"bounce":0.2}""");
        point.GetProperty("n").GetInt32().Should().Be(2);
        point.GetProperty("metrics").GetProperty("level").GetRawText().Should().Be("""{"n":2,"mean":15,"std":7.0710678118654755,"min":10,"max":20}""");

        // The CSV, served and stored.
        var csv = await client.GetAsync($"/api/sweeps/{id}/results?format=csv");
        csv.Content.Headers.ContentType!.ToString().Should().Be("text/csv; charset=utf-8");
        csv.Content.Headers.ContentDisposition!.ToString().Should().Be($"attachment; filename=\"sweep-{id}-results.csv\"");
        csv.Headers.GetValues("Content-Security-Policy").Single().Should().Be("default-src 'none'; sandbox");
        var text = await csv.Content.ReadAsStringAsync();
        text.Split('\n')[0].Should().Be("point,seed,status,run_id,n,bounce,level,summary.final");
        Encoding.UTF8.GetString(storage.Objects[$"s3://chaox/sweeps/{id}/results.csv"].Bytes).Should().Be(text);
        Encoding.UTF8.GetString(storage.Objects[$"s3://chaox/sweeps/{id}/points.csv"].Bytes).Should().StartWith(
            "point,n,param.n,bounce,level.mean,level.std,level.min,level.max,summary.final.mean");

        // Listed with the simulation's sweeps and the workspace's (not as a scratch sweep).
        var slug = await client.PersonalSlugAsync();
        (await client.GetIdsAsync($"/api/simulations/{simulation}/sweeps")).Should().Equal(id);
        (await client.GetItemsAsync($"/api/workspaces/{slug}/sweeps")).GetArrayLength().Should().Be(1);
        (await client.GetItemsAsync($"/api/workspaces/{slug}/sweeps?scratch=true")).GetArrayLength().Should().Be(0);
    }

    [PostgresFact]
    public async Task ASearch_ChoosesEachRoundFromTheOnesBefore_AndListsItsBestTryFirst()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage);
        // Every run gives n + seed, but those of the lower quarter fail.
        SweepTestSupport.CompleteRuns(factory, runner, storage,
            (values, seed) => values.GetProperty("n").GetInt32() < 25 && seed == 2 ? "failed" : "completed");
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        var created = await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps", new
        {
            axes = new { n = new { from = 1, to = 100 } }, mode = "search", samples = 30, sampleSeed = 1, seeds = 2, steps = 10,
            goal = new { metric = "final" }
        })).Content.ReadFromJsonAsync<JsonElement>();
        var id = created.GetProperty("id").GetGuid();
        created.GetProperty("spec").GetRawText().Should().Be(
            """{"axes":{"n":{"from":1,"to":100,"log":false,"integer":true}},"mode":"search","samples":30,"sampleSeed":1,"goal":{"metric":"final","aim":"lowest"},"round":8,"seeds":[1,2],"params":{},"steps":10,"kind":"quick","points":30}""");
        var ended = await SweepTestSupport.DriveAsync(factory, client, id);

        ended.GetProperty("status").GetString().Should().Be("completed");
        ended.GetProperty("done").GetInt32().Should().Be(60);
        var results = await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{id}/results?aggregate=point");
        results.GetProperty("columns")[0].GetString().Should().Be("summary.final", "the goal comes first");
        var points = results.GetProperty("points").EnumerateArray().ToList();
        points.Should().HaveCount(30);
        // A try with a failed seed counts as the worst, however low its other run came out.
        var goals = points.Select(p => p.GetProperty("goal") is { ValueKind: JsonValueKind.Number } goal ? goal.GetDouble() : (double?)null).ToList();
        goals.OfType<double>().Should().BeInAscendingOrder().And.OnlyContain(goal => goal >= 26.5);
        goals.SkipWhile(goal => goal is not null).Should().OnlyContain(goal => goal == null).And.NotBeEmpty();
        goals[0].Should().BeLessThan(29, "the later rounds close in on it");

        // What ran is what the results say was tried, so no round began before the ones it follows from had ended.
        var runs = await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{id}/results");
        var rows = runs.GetProperty("rows").EnumerateArray().ToList();
        rows.Select(r => (r.GetProperty("point").GetInt32(), r.GetProperty("seed").GetInt64())).Take(4).Should().Equal((0, 1), (0, 2), (1, 1), (1, 2));
        rows.Should().HaveCount(60).And.OnlyContain(r =>
            runner.Submitted[r.GetProperty("runId").GetGuid()].ParamsJson == r.GetProperty("params").GetRawText());

        // With one row per run, each try's number is in a list of its own, by point.
        var reached = runs.GetProperty("goals").EnumerateArray().Select(goal => goal.GetRawText()).ToList();
        reached.Should().HaveCount(30);
        points.Should().OnlyContain(p => reached[p.GetProperty("point").GetInt32()] == p.GetProperty("goal").GetRawText());
    }

    [PostgresTheory]
    [InlineData("completed", "partial", "no-goal", "The search stopped after 8 runs: none of them gave the number miss. They gave final, level.")]
    [InlineData("time_limit", "partial", "no-goal", "The search stopped after 8 runs: none of them completed in the time limit.")]
    [InlineData("failed", "failed", "no-results", null)]
    public async Task ASearchWhoseFirstRoundGivesNothingToGoBy_Stops(string end, string status, string code, string? message)
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage);
        SweepTestSupport.CompleteRuns(factory, runner, storage, (_, _) => end);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        var created = await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps", new
        {
            axes = new { n = new { from = 1, to = 100 } }, mode = "search", samples = 100, goal = new { metric = "miss" }
        })).Content.ReadFromJsonAsync<JsonElement>();
        var ended = await SweepTestSupport.DriveAsync(factory, client, created.GetProperty("id").GetGuid());

        ended.GetProperty("status").GetString().Should().Be(status);
        ended.GetProperty("error").GetProperty("code").GetString().Should().Be(code);
        if (message is not null)
            ended.GetProperty("error").GetProperty("message").GetString().Should().Be(message);
        runner.Submissions.Should().Be(8, "more tries would only cost");
    }

    [PostgresFact]
    public async Task RunsThatFail_CountAsDone_AndAreLeftOutOfTheStats()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage);
        SweepTestSupport.CompleteRuns(factory, runner, storage, (p, seed) => seed == 2 ? "failed" : "completed");
        var client = factory.CreateClient();
        var slug = await client.PersonalSlugAsync();

        var sweep = await (await client.PostAsJsonAsync($"/api/workspaces/{slug}/sweeps",
            new { source = McpTools.Source, axes = new { n = new[] { 2, 4 } }, seeds = 2 })).Content.ReadFromJsonAsync<JsonElement>();
        var ended = await SweepTestSupport.DriveAsync(factory, client, sweep.GetProperty("id").GetGuid());

        ended.GetProperty("status").GetString().Should().Be("completed");
        (ended.GetProperty("done").GetInt32(), ended.GetProperty("failed").GetInt32()).Should().Be((4, 2));
        ended.GetProperty("simulationId").ValueKind.Should().Be(JsonValueKind.Null);
        var points = (await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{ended.GetProperty("id").GetGuid()}/results?aggregate=point")).GetProperty("points");
        points[0].GetProperty("n").GetInt32().Should().Be(1);
        points[0].GetProperty("metrics").GetProperty("level").GetRawText().Should().Be("""{"n":1,"mean":2,"std":null,"min":2,"max":2}""");
        (await client.GetItemsAsync($"/api/workspaces/{slug}/sweeps?scratch=true")).GetArrayLength().Should().Be(1);
    }

    [PostgresFact]
    public async Task ASweepWhereEveryRunFails_EndsFailed_SayingWhichRunToRead()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage);
        SweepTestSupport.CompleteRuns(factory, runner, storage, (_, _) => "failed");
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        var id = (await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps", new { axes = new { n = new[] { 1, 2 } } }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        var ended = await SweepTestSupport.DriveAsync(factory, client, id);

        ended.GetProperty("status").GetString().Should().Be("failed");
        ended.GetProperty("error").GetProperty("code").GetString().Should().Be("no-results");
        ended.GetProperty("error").GetProperty("message").GetString()
            .Should().Contain("ended failed. Open it to see why.").And.NotContain("get_run", "people read it in the app");
        var tool = await (await McpRpc.WithKeyAsync(client)).StructuredAsync("get_sweep", new { sweep_id = id.ToString() });
        tool["error"]!["message"]!.GetValue<string>().Should().EndWith("Open it to see why. Read it with get_run.");
    }

    [PostgresFact]
    public async Task Sweeps_AreListedPageByPage_NewestFirst()
    {
        await using var factory = Factory(new FakeCloudRunner(), new InMemoryObjectStorage());
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var made = new List<Guid>();
        for (var i = 0; i < 3; i++)
            made.Insert(0, (await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps", new { axes = new { n = new[] { 1, 2 } } }))
                .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid());

        foreach (var list in new[] { $"/api/simulations/{simulation}/sweeps", $"/api/workspaces/{await client.PersonalSlugAsync()}/sweeps" })
        {
            (await client.GetIdsOneByOneAsync(list)).Should().Equal(made);
            (await client.GetAsync(list + "?cursor=nonsense")).StatusCode.Should().Be(HttpStatusCode.BadRequest);
        }
    }

    [PostgresFact]
    public async Task ARunRefusedWhileASweepHoldsTheOnlySlot_NamesTheSweep()
    {
        await using var factory = Factory(new FakeCloudRunner(), new InMemoryObjectStorage());
        factory.Plan = TestClaims.Limited("concurrent_cloud_runs", 1);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var id = (await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps", new { axes = new { n = new[] { 1, 2, 3 } } }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        await SweepTestSupport.PassAsync(factory);

        var refused = await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "quick" });

        refused.StatusCode.Should().Be(HttpStatusCode.PaymentRequired);
        var problem = await refused.Content.ReadFromJsonAsync<JsonElement>();
        problem.GetProperty("limit").GetString().Should().Be("concurrent_cloud_runs");
        problem.GetProperty("sweepId").GetGuid().Should().Be(id);
        problem.GetProperty("detail").GetString().Should()
            .Be("The sweep of “Sim” is using this workspace's only server run. Wait for it to finish, cancel it, or upgrade.");
    }

    [PostgresFact]
    public async Task WithNoRunSlots_NewSweepsAreRefused_AndQueuedOnesStopWaiting()
    {
        var runner = new FakeCloudRunner();
        await using var factory = Factory(runner, new InMemoryObjectStorage());
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var path = $"/api/simulations/{simulation}/sweeps";
        var spec = new { axes = new { n = new[] { 1, 2 } } };
        var queued = await client.PostAsJsonAsync(path, spec);
        var id = (await queued.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();

        factory.Plan = TestClaims.Limited("concurrent_cloud_runs", 0);
        var downgraded = factory.CreateClient();
        var refused = await downgraded.PostAsJsonAsync(path, spec);
        await SweepTestSupport.PassAsync(factory);
        var ended = await downgraded.GetFromJsonAsync<JsonElement>($"/api/sweeps/{id}");

        ended.GetProperty("status").GetString().Should().Be("failed");
        ended.GetProperty("error").GetProperty("code").GetString().Should().Be("limit-reached");
        refused.StatusCode.Should().Be(HttpStatusCode.PaymentRequired);
        (await refused.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("limit").GetString().Should().Be("concurrent_cloud_runs");
        runner.Submissions.Should().Be(0);
    }

    [PostgresFact]
    public async Task WhenUsageRunsOut_TheSweepEndsPartial_AndKeepsItsResults()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        var meter = new FakeUsageMeter { Grants = 3 };
        await using var factory = Factory(runner, storage, services: s =>
        {
            s.RemoveAll<IUsageMeter>();
            s.AddSingleton<IUsageMeter>(meter);
        });
        SweepTestSupport.CompleteRuns(factory, runner, storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        var id = (await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps",
            new { axes = new { n = new[] { 1, 2, 3, 4, 5 } }, seeds = 2 })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        var ended = await SweepTestSupport.DriveAsync(factory, client, id);

        ended.GetProperty("status").GetString().Should().Be("partial");
        ended.GetProperty("total").GetInt32().Should().Be(10);
        ended.GetProperty("done").GetInt32().Should().Be(3, "the runs the meter allowed ran to the end");
        ended.GetProperty("error").GetProperty("code").GetString().Should().Be("usage-limit");
        ended.GetProperty("error").GetProperty("message").GetString().Should().StartWith("The sweep stopped early, keeping its results");
        runner.Submissions.Should().Be(3);
        (await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{id}/results")).GetProperty("rows").GetArrayLength().Should().Be(3);

        // Nothing more starts later.
        await SweepTestSupport.PassAsync(factory);
        meter.Grants = int.MaxValue;
        await SweepTestSupport.PassAsync(factory);
        runner.Submissions.Should().Be(3);
    }

    [PostgresFact]
    public async Task APassPlannedBeforeAnotherStartedRuns_CountsThoseRuns()
    {
        // Two schedulers (two replicas) plan from the same snapshot; the second takes the lease only once the first
        // has started its runs and let the lease go.
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage, new() { ["Runs:Sweeps:MaxConcurrentRuns"] = "3" });
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var response = await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps", new
        {
            axes = new { n = new[] { 1, 2, 3, 4, 5 } },
            seeds = 2,
            steps = 10
        });
        response.StatusCode.Should().Be(HttpStatusCode.Created);
        var id = (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();

        for (var pass = 0; pass < 2; pass++)
        {
            using var scope = factory.Services.CreateScope();
            await scope.ServiceProvider.GetRequiredService<SweepScheduler>()
                .ProcessAsync(id, allowance: 3, plannedNextIndex: 0, CancellationToken.None);
        }

        runner.Submissions.Should().Be(3, "the second pass planned before the first one's runs started");
        (await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{id}")).GetProperty("running").GetInt32().Should().Be(3);
    }

    [PostgresFact]
    public async Task Cancel_StopsTheSweepAndItsRuns()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage, new() { ["Runs:Sweeps:MaxConcurrentRuns"] = "3" });
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var id = (await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps",
            new { axes = new { n = Enumerable.Range(1, 10).ToArray() } })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();

        await SweepTestSupport.PassAsync(factory);
        var going = await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{id}");
        going.GetProperty("status").GetString().Should().Be("running");
        going.GetProperty("running").GetInt32().Should().Be(3, "at most Runs:Sweeps:MaxConcurrentRuns at once");
        await SweepTestSupport.PassAsync(factory);
        runner.Submissions.Should().Be(3, "the runs are still going");

        var cancelled = await client.PostAsync($"/api/sweeps/{id}/cancel", null);

        cancelled.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await cancelled.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("status").GetString().Should().Be("canceled");
        body.GetProperty("running").GetInt32().Should().Be(0);
        runner.CancelledRuns.Should().HaveCount(3);
        var ended = await SweepTestSupport.DriveAsync(factory, client, id);
        (ended.GetProperty("done").GetInt32(), ended.GetProperty("failed").GetInt32()).Should().Be((3, 3), "cancelled runs have no result");
        runner.Submissions.Should().Be(3);
        // Cancelling again changes nothing.
        (await client.PostAsync($"/api/sweeps/{id}/cancel", null)).StatusCode.Should().Be(HttpStatusCode.OK);
    }

    [PostgresFact]
    public async Task DeletingASweepsLatestRecordedRun_DoesntStartItsIndexAgain()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage, new() { ["Runs:Sweeps:MaxConcurrentRuns"] = "2" });
        var client = factory.CreateClient();
        var slug = await client.PersonalSlugAsync();
        var sweep = (await (await client.PostAsJsonAsync($"/api/workspaces/{slug}/sweeps",
            new { source = McpTools.Source, axes = new { n = new[] { 1, 2, 3 } } })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        Guid RunFor(int n) => runner.Submitted.Single(s => JsonDocument.Parse(s.Value.ParamsJson).RootElement.GetProperty("n").GetDouble() == n).Key;
        async Task CompleteAsync(Guid run) =>
            (await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", stepsCompleted = 1, durationSeconds = 1 }))
                .StatusCode.Should().Be(HttpStatusCode.OK);

        await SweepTestSupport.PassAsync(factory);
        runner.Submissions.Should().Be(2, "at most Runs:Sweeps:MaxConcurrentRuns at once");
        await CompleteAsync(RunFor(2));
        await SweepTestSupport.PassAsync(factory);
        runner.Submissions.Should().Be(3, "the second run was recorded and the last one started");
        var last = RunFor(3);
        await CompleteAsync(last);
        await SweepTestSupport.PassAsync(factory);
        (await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{sweep}")).GetProperty("done").GetInt32().Should().Be(2);

        // The last run, recorded, is deleted while the first still goes: its index must not start again.
        (await client.DeleteAsync($"/api/runs/{last}")).StatusCode.Should().Be(HttpStatusCode.NoContent);
        await SweepTestSupport.PassAsync(factory);
        runner.Submissions.Should().Be(3, "every index has started once");

        await CompleteAsync(RunFor(1));
        var ended = await SweepTestSupport.DriveAsync(factory, client, sweep);
        ended.GetProperty("status").GetString().Should().Be("completed");
        ended.GetProperty("done").GetInt32().Should().Be(3);
        runner.Submissions.Should().Be(3);
        var rows = (await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{sweep}/results?aggregate=run")).GetProperty("rows");
        rows.EnumerateArray().Select(r => r.GetProperty("runId").GetGuid()).Should().Contain(last, "the deleted run's result stays");
    }

    [PostgresFact]
    public async Task ARunThatCantBeStopped_MakesTheCancel503_ButTheSweepIsDeleted_AndErasedOnceItStops()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var id = (await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps",
            new { axes = new { n = new[] { 1, 2 } } })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        await SweepTestSupport.PassAsync(factory);
        runner.FailCancels = true;

        var refused = await client.PostAsync($"/api/sweeps/{id}/cancel", null);

        refused.StatusCode.Should().Be(HttpStatusCode.ServiceUnavailable);
        (await refused.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString().Should().Be("run-not-stopped");
        (await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{id}")).GetProperty("status").GetString().Should().Be("canceled");

        (await client.DeleteAsync($"/api/sweeps/{id}")).StatusCode.Should().Be(HttpStatusCode.NoContent);
        (await SweepTestSupport.EraseAsync(factory)).Should().Be(0, "its run is still going");
        runner.FailCancels = false;
        (await SweepTestSupport.EraseAsync(factory)).Should().Be(1);
        await factory.ExecuteDbContextAsync(async db =>
        {
            (await db.Sweeps.AnyAsync()).Should().BeFalse();
            (await db.Runs.AnyAsync()).Should().BeFalse();
        });
    }

    [PostgresFact]
    public async Task Delete_RemovesTheSweep_ItsRuns_AndItsResults()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage);
        SweepTestSupport.CompleteRuns(factory, runner, storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var id = (await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps",
            new { axes = new { n = new[] { 1, 2 } } })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        await SweepTestSupport.DriveAsync(factory, client, id);
        var runIds = (await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{id}/results")).GetProperty("rows").EnumerateArray()
            .Select(r => r.GetProperty("runId").GetGuid()).ToList();
        storage.Objects.Keys.Should().Contain($"s3://chaox/sweeps/{id}/results.csv");

        (await client.DeleteAsync($"/api/sweeps/{id}")).StatusCode.Should().Be(HttpStatusCode.NoContent);

        (await client.GetAsync($"/api/sweeps/{id}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await client.GetIdsAsync($"/api/simulations/{simulation}/sweeps")).Should().BeEmpty();
        (await SweepTestSupport.EraseAsync(factory)).Should().Be(1);
        foreach (var run in runIds)
            (await client.GetAsync($"/api/runs/{run}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        storage.Objects.Keys.Should().NotContain(k => k.Contains($"/sweeps/{id}/") || runIds.Any(r => k.Contains(r.ToString())));
        (await client.DeleteAsync($"/api/sweeps/{id}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [PostgresFact]
    public async Task ResultsThatStorageCantDelete_AreTriedAgain()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage);
        SweepTestSupport.CompleteRuns(factory, runner, storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var id = (await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps",
            new { axes = new { n = new[] { 1 } } })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        await SweepTestSupport.DriveAsync(factory, client, id);
        storage.FailDeletes = true;

        (await client.DeleteAsync($"/api/sweeps/{id}")).StatusCode.Should().Be(HttpStatusCode.NoContent);

        (await SweepTestSupport.EraseAsync(factory)).Should().Be(0);
        (await client.GetAsync($"/api/sweeps/{id}")).StatusCode.Should().Be(HttpStatusCode.NotFound, "it is gone for people already");
        storage.FailDeletes = false;
        (await SweepTestSupport.EraseAsync(factory)).Should().Be(1);
        storage.Objects.Keys.Should().NotContain(k => k.Contains($"/sweeps/{id}/"));
    }

    [PostgresFact]
    public async Task ResultsWrittenWhileTheSweepIsDeleted_AreDeletedToo()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage);
        SweepTestSupport.CompleteRuns(factory, runner, storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var id = (await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps",
            new { axes = new { n = new[] { 1 } } })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        // The sweep is deleted while the scheduler writes its results: they land after the deletion removed sweeps/{id}/.
        HttpStatusCode? deleted = null;
        storage.BeforeUpload = async uri =>
        {
            if (deleted is not null || !uri.EndsWith($"sweeps/{id}/results.csv", StringComparison.Ordinal))
                return;
            deleted = (await client.DeleteAsync($"/api/sweeps/{id}")).StatusCode;
            await SweepTestSupport.EraseAsync(factory);
        };

        var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(20);
        while (deleted is null && DateTime.UtcNow < deadline)
        {
            await SweepTestSupport.PassAsync(factory);
            await Task.Delay(50);
        }

        deleted.Should().Be(HttpStatusCode.NoContent);
        (await client.GetAsync($"/api/sweeps/{id}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        storage.Objects.Keys.Should().NotContain(k => k.Contains($"/sweeps/{id}/"));
    }

    [PostgresFact]
    public async Task ResultsLandingWhileTheSweepsRecordIsDeleted_AreDeletedToo()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage);
        SweepTestSupport.CompleteRuns(factory, runner, storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var id = (await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps",
            new { axes = new { n = new[] { 1 } } })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        await SweepTestSupport.DriveAsync(factory, client, id);
        // A results upload under way lands just after the deletion cleared sweeps/{id}/, before the record goes.
        var late = $"s3://chaox/sweeps/{id}/results.csv";
        var landed = false;
        storage.AfterDeletePrefix = prefix =>
        {
            if (!landed && late.StartsWith(prefix, StringComparison.Ordinal))
            {
                landed = true;
                storage.Objects[late] = ("late"u8.ToArray(), "text/csv");
            }
        };

        (await client.DeleteAsync($"/api/sweeps/{id}")).StatusCode.Should().Be(HttpStatusCode.NoContent);
        (await SweepTestSupport.EraseAsync(factory)).Should().Be(1);

        landed.Should().BeTrue();
        storage.Objects.Keys.Should().NotContain(k => k.Contains($"/sweeps/{id}/"));
    }

    [PostgresFact]
    public async Task DeletingTheSimulation_DeletesItsSweeps()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage);
        SweepTestSupport.CompleteRuns(factory, runner, storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var done = (await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps",
            new { axes = new { n = new[] { 1 } } })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        await SweepTestSupport.DriveAsync(factory, client, done);
        var pending = (await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps",
            new { axes = new { n = new[] { 1, 2 } } })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();

        (await client.DeleteAsync($"/api/simulations/{simulation}")).StatusCode.Should().Be(HttpStatusCode.NoContent);

        (await client.GetAsync($"/api/sweeps/{done}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await client.GetAsync($"/api/sweeps/{pending}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        await SweepTestSupport.PassAsync(factory);
        runner.Submissions.Should().Be(1, "the pending sweep started nothing");

        (await client.DeleteAsync($"/api/simulations/{simulation}?permanent=true")).StatusCode.Should().Be(HttpStatusCode.NoContent);
        (await factory.EraseSimulationsAsync()).Should().Be(1);
        storage.Objects.Keys.Should().NotContain(k => k.Contains("/sweeps/"));
    }

    [PostgresFact]
    public async Task ExpiredSweeps_AreDeleted_WithWhatIsLeftOfTheirRuns()
    {
        var time = new MutableTime(DateTimeOffset.UtcNow);
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage, null,
            s => s.AddSingleton<TimeProvider>(time));
        factory.Plan = TestClaims.Limited("run_retention_days", 1);
        SweepTestSupport.CompleteRuns(factory, runner, storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var id = (await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps",
            new { axes = new { n = new[] { 1, 2 } } })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        await SweepTestSupport.DriveAsync(factory, client, id);
        var sweeper = factory.Services.GetRequiredService<SweepRetentionSweeper>();

        (await sweeper.SweepAsync(CancellationToken.None)).Should().Be(0);
        time.Now += TimeSpan.FromDays(2);
        (await sweeper.SweepAsync(CancellationToken.None)).Should().Be(1);

        (await client.GetAsync($"/api/sweeps/{id}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await client.GetItemsAsync($"/api/simulations/{simulation}/runs?sweep={id}")).GetArrayLength().Should().Be(0);
    }

    [PostgresFact]
    public async Task RunLists_LeaveSweepsRunsOut_AndListOneSweepsRunsOnRequest_PagingEitherWay()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = Factory(runner, storage);
        var client = factory.CreateClient();
        var slug = await client.PersonalSlugAsync();
        var simulation = await client.CreateSimulationIdAsync();
        var sweep = (await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps",
            new { axes = new { n = new[] { 1, 2, 3, 4 } } })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        await SweepTestSupport.PassAsync(factory);
        // Ordinary runs before and after the sweep's, so the pages would mix them if the filter were applied after paging.
        var ordinary = new List<Guid>();
        for (var i = 0; i < 3; i++)
            ordinary.Add((await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch" }))
                .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid());
        var scratchSweep = (await (await client.PostAsJsonAsync($"/api/workspaces/{slug}/sweeps",
            new { source = McpTools.Source, axes = new { n = new[] { 1, 2 } } })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        await SweepTestSupport.PassAsync(factory);
        var scratch = (await (await client.PostAsJsonAsync($"/api/workspaces/{slug}/runs", new { source = McpTools.Source, kind = "batch" }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        runner.Submissions.Should().Be(10);

        var list = $"/api/simulations/{simulation}/runs";
        (await client.GetIdsOneByOneAsync(list)).Should().BeEquivalentTo(ordinary);
        var points = await client.GetIdsOneByOneAsync($"{list}?sweep={sweep}");
        points.Should().HaveCount(4).And.NotContain(ordinary);
        (await client.GetIdsAsync($"{list}?sweep={scratchSweep}")).Should().BeEmpty("that sweep isn't this simulation's");

        var everywhere = $"/api/workspaces/{slug}/runs";
        (await client.GetIdsAsync($"{everywhere}?scratch=true")).Should().Equal(scratch);
        (await client.GetItemsAsync($"{everywhere}?scratch=true&sweep={scratchSweep}")).EnumerateArray()
            .Select(run => run.GetProperty("sweepId").GetGuid()).Should().Equal(scratchSweep, scratchSweep);
        (await client.GetIdsAsync(everywhere)).Should().BeEquivalentTo(ordinary.Append(scratch));
        (await client.GetIdsAsync($"{everywhere}?sweep={sweep}")).Should().BeEquivalentTo(points);
    }

    [PostgresFact]
    public async Task ASpecThatDoesntFitTheSimulation_Is400_NamingEachField()
    {
        await using var factory = Factory(new FakeCloudRunner(), new InMemoryObjectStorage());
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        var response = await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps",
            new { axes = new { beta = new[] { 1 }, n = new[] { 0, 1000 } }, seeds = 0 });

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("errors").EnumerateObject().Select(e => e.Name).Should().BeEquivalentTo(["axes.beta", "axes.n", "seeds"]);
        (await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps", new { axes = new { n = new[] { 1 } }, version = 9 }))
            .StatusCode.Should().Be(HttpStatusCode.NotFound);
        var slug = await client.PersonalSlugAsync();
        (await client.PostAsJsonAsync($"/api/workspaces/{slug}/sweeps", new { axes = new { n = new[] { 1 } } }))
            .StatusCode.Should().Be(HttpStatusCode.BadRequest, "a scratch sweep needs source");
        (await client.PostAsync($"/api/simulations/{simulation}/sweeps", new StringContent("""{"axes":{"n":[1],"n":[2]}}""", Encoding.UTF8, "application/json")))
            .StatusCode.Should().Be(HttpStatusCode.BadRequest, "nobody can say which n was meant");
    }

    [PostgresFact]
    public async Task CodeThatDoesntLoad_CantBeSwept()
    {
        var runner = new FakeCloudRunner { CheckResponse = _ => FakeCloudRunner.Failed("SyntaxError: invalid syntax", 2) };
        await using var factory = Factory(runner, new InMemoryObjectStorage());
        var client = factory.CreateClient();
        var slug = await client.PersonalSlugAsync();

        var response = await client.PostAsJsonAsync($"/api/workspaces/{slug}/sweeps", new { source = "x = (", axes = new { n = new[] { 1 } } });

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("errors").GetProperty("source")[0].GetString().Should().Contain("line 2: SyntaxError: invalid syntax");
        runner.Checks.Should().HaveCount(1, "the parameters of code that isn't a saved version come from a server check");
    }

    [PostgresFact]
    public async Task TheWorkspacesSweepLimit_AndTheServersCap_AreEnforced()
    {
        await using var factory = Factory(new FakeCloudRunner(), new InMemoryObjectStorage());
        factory.Plan = TestClaims.Limited("max_sweep_runs", 200);
        await using var capped = Factory(new FakeCloudRunner(), new InMemoryObjectStorage(), new()
        {
            ["Runs:Sweeps:MaxRuns"] = "300"
        });
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        var allowed = await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps", new { axes = new { n = Enumerable.Range(1, 100).ToArray() }, seeds = 2 });
        var refused = await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps", new { axes = new { n = Enumerable.Range(1, 201).ToArray() } });

        allowed.StatusCode.Should().Be(HttpStatusCode.Created, "the plan allows 200 runs a sweep");
        refused.StatusCode.Should().Be(HttpStatusCode.PaymentRequired);
        var problem = await refused.Content.ReadFromJsonAsync<JsonElement>();
        problem.GetProperty("type").GetString().Should().Be("limit-reached");
        problem.GetProperty("limit").GetString().Should().Be("max_sweep_runs");
        problem.GetProperty("max").GetInt32().Should().Be(200);
        var workspaces = await client.GetFromJsonAsync<JsonElement>("/api/workspaces");
        workspaces[0].GetProperty("entitlements").GetProperty("limits").GetProperty("max_sweep_runs").GetInt32().Should().Be(200);

        var other = capped.CreateClient();
        var otherSimulation = await other.CreateSimulationIdAsync();
        (await other.PostAsJsonAsync($"/api/simulations/{otherSimulation}/sweeps", new { axes = new { n = Enumerable.Range(1, 300).ToArray() } }))
            .StatusCode.Should().Be(HttpStatusCode.Created, "a plan without max_sweep_runs is unlimited");
        (await other.PostAsJsonAsync($"/api/simulations/{otherSimulation}/sweeps", new { axes = new { n = Enumerable.Range(1, 300).ToArray() }, seeds = 2 }))
            .StatusCode.Should().Be(HttpStatusCode.BadRequest, "Runs:Sweeps:MaxRuns caps every sweep");
        (await other.GetFromJsonAsync<JsonElement>("/api/config")).GetProperty("settings").GetProperty("runs").GetProperty("maxSweepRuns").GetInt32().Should().Be(300);
    }

    [PostgresFact]
    public async Task TheRunsTimeLimit_MustFitMaxRunMinutes_AndServerRunsMustBeOn()
    {
        await using var factory = Factory(new FakeCloudRunner(), new InMemoryObjectStorage());
        factory.Plan = TestClaims.Limited("max_run_minutes", 5);
        await using var noRuns = new ChaoxApiFactory();
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        var refused = await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps",
            new { axes = new { n = new[] { 1 } }, kind = "batch", timeLimitSeconds = 600 });
        var allowed = await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps", new { axes = new { n = new[] { 1 } }, kind = "batch" });

        refused.StatusCode.Should().Be(HttpStatusCode.PaymentRequired);
        (await refused.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("limit").GetString().Should().Be("max_run_minutes");
        allowed.StatusCode.Should().Be(HttpStatusCode.Created, "the default time limit is cut to max_run_minutes, as for runs");
        var plain = noRuns.CreateClient();
        var plainSimulation = await plain.CreateSimulationIdAsync();
        (await plain.PostAsJsonAsync($"/api/simulations/{plainSimulation}/sweeps", new { axes = new { n = new[] { 1 } } }))
            .StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [PostgresFact]
    public async Task Sweeps_AndTheirChildrenRemainWorkspaceOnlyAfterPublishing()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = ApiKeyTests.OidcFactory(runner, storage: storage);
        SweepTestSupport.CompleteRuns(factory, runner, storage);
        var alice = factory.SignedIn("user|alice", TestClaims.Team("owner"));
        var vera = factory.SignedIn("user|vera", TestClaims.Team("viewer"));
        var bob = factory.SignedIn("user|bob");
        var anonymous = factory.Anonymous();
        const string team = "lab";
        var created = await alice.PostAsJsonAsync($"/api/workspaces/{team}/simulations", new { name = "Public", isPublic = true });
        var simulation = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        var source = (await alice.GetFromJsonAsync<JsonElement>($"/api/simulations/{simulation}")).GetProperty("currentSourceCode").GetString()!;

        async Task<Guid> SweepAsync(string path, object body) =>
            (await (await alice.PostAsJsonAsync(path, body)).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        var saved = await SweepAsync($"/api/simulations/{simulation}/sweeps", new { axes = new { n = new[] { 1 } } });
        var draft = await SweepAsync($"/api/simulations/{simulation}/sweeps", new { source = source + "\n# draft\n", axes = new { n = new[] { 1 } } });
        var scratch = await SweepAsync($"/api/workspaces/{team}/sweeps", new { source = McpTools.Source, axes = new { n = new[] { 1 } } });

        foreach (var id in new[] { saved, draft, scratch })
        {
            (await vera.GetAsync($"/api/sweeps/{id}")).StatusCode.Should().Be(HttpStatusCode.OK, "a Viewer reads the workspace's sweeps");
            (await vera.GetAsync($"/api/sweeps/{id}/results")).StatusCode.Should().Be(HttpStatusCode.OK);
            (await vera.PostAsync($"/api/sweeps/{id}/cancel", null)).StatusCode.Should().Be(HttpStatusCode.Forbidden);
            (await vera.DeleteAsync($"/api/sweeps/{id}")).StatusCode.Should().Be(HttpStatusCode.Forbidden);
            (await bob.PostAsync($"/api/sweeps/{id}/cancel", null)).StatusCode.Should().Be(HttpStatusCode.NotFound);
            (await bob.DeleteAsync($"/api/sweeps/{id}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        }
        (await alice.PostAsync($"/api/simulations/{simulation}/versions", null)).EnsureSuccessStatusCode();
        // Publishing code must not expose the team's experiments or results.
        foreach (var outsider in new[] { bob, anonymous })
        {
            foreach (var id in new[] { saved, draft, scratch })
            {
                (await outsider.GetAsync($"/api/sweeps/{id}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
                (await outsider.GetAsync($"/api/sweeps/{id}/results?format=csv")).StatusCode.Should().Be(HttpStatusCode.NotFound);
            }
            (await outsider.GetItemsAsync($"/api/simulations/{simulation}/sweeps")).GetArrayLength().Should().Be(0);
        }
        (await alice.GetItemsAsync($"/api/simulations/{simulation}/sweeps")).GetArrayLength().Should().Be(2);
        (await vera.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps", new { axes = new { n = new[] { 1 } } })).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await vera.PostAsJsonAsync($"/api/workspaces/{team}/sweeps", new { source = McpTools.Source, axes = new { n = new[] { 1 } } })).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await bob.PostAsJsonAsync($"/api/workspaces/{team}/sweeps", new { source = McpTools.Source, axes = new { n = new[] { 1 } } })).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await bob.GetAsync($"/api/workspaces/{team}/sweeps")).StatusCode.Should().Be(HttpStatusCode.NotFound);

        // The draft sweep's runs are members-only too, in lists and by id.
        await SweepTestSupport.DriveAsync(factory, alice, draft);
        (await anonymous.GetItemsAsync($"/api/simulations/{simulation}/runs?sweep={draft}")).GetArrayLength().Should().Be(0);
        (await alice.GetItemsAsync($"/api/simulations/{simulation}/runs?sweep={draft}")).GetArrayLength().Should().Be(1);
        var draftRun = (await alice.GetFromJsonAsync<JsonElement>($"/api/sweeps/{draft}/results")).GetProperty("rows")[0].GetProperty("runId").GetGuid();
        (await anonymous.GetAsync($"/api/runs/{draftRun}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        await SweepTestSupport.DriveAsync(factory, alice, saved);
        var savedRun = (await alice.GetFromJsonAsync<JsonElement>($"/api/sweeps/{saved}/results")).GetProperty("rows")[0].GetProperty("runId").GetGuid();
        (await anonymous.GetAsync($"/api/runs/{savedRun}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await anonymous.GetItemsAsync($"/api/simulations/{simulation}/runs?sweep={saved}")).GetArrayLength().Should().Be(0);
        (await bob.GetAsync($"/api/workspaces/{team}/runs?sweep={scratch}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [PostgresFact]
    public async Task ApiKeys_ReadSweepsWithRead_AndStartAndCancelThemWithRun_ButNeverDelete()
    {
        var runner = new FakeCloudRunner();
        await using var factory = ApiKeyTests.OidcFactory(runner);
        var ada = factory.SignedIn("user|ada");
        var slug = await ada.PersonalSlugAsync();
        var reader = Bearer(factory, await ApiKeyTests.MakeKeyAsync(ada, "read"));
        var runnerToken = Bearer(factory, await ApiKeyTests.MakeKeyAsync(ada, "read", "run"));
        var body = new { source = McpTools.Source, axes = new { n = new[] { 1, 2 } } };

        var refused = await reader.PostAsJsonAsync($"/api/workspaces/{slug}/sweeps", body);
        var created = await runnerToken.PostAsJsonAsync($"/api/workspaces/{slug}/sweeps", body);
        var id = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();

        refused.StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await refused.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("scope").GetString().Should().Be("run");
        created.StatusCode.Should().Be(HttpStatusCode.Created);
        (await reader.GetAsync($"/api/sweeps/{id}")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await reader.GetAsync($"/api/sweeps/{id}/results?format=csv")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await reader.PostAsync($"/api/sweeps/{id}/cancel", null)).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await runnerToken.PostAsync($"/api/sweeps/{id}/cancel", null)).StatusCode.Should().Be(HttpStatusCode.OK);
        var delete = await runnerToken.DeleteAsync($"/api/sweeps/{id}");
        delete.StatusCode.Should().Be(HttpStatusCode.Forbidden, "deleting needs an interactive sign-in");
        (await delete.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be("insufficient-scope");
    }

    [PostgresFact]
    public async Task ASignedResultsLink_ServesTheCsvToAnyone_UntilItExpires()
    {
        var time = new MutableTime(DateTimeOffset.UtcNow);
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = ApiKeyTests.OidcFactory(runner, time: time, storage: storage);
        SweepTestSupport.CompleteRuns(factory, runner, storage);
        var ada = factory.SignedIn("user|ada");
        var id = (await (await ada.PostAsJsonAsync($"/api/workspaces/{await ada.PersonalSlugAsync()}/sweeps",
            new { source = McpTools.Source, axes = new { n = new[] { 1, 2 } } })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        await SweepTestSupport.DriveAsync(factory, ada, id);
        var links = factory.Services.GetRequiredService<ISignedLinks>();
        var anyone = factory.CreateClient();
        var link = new Uri(links.Create($"/api/sweeps/{id}/results?format=csv&aggregate=run"));

        var response = await anyone.GetAsync(link.PathAndQuery);

        response.StatusCode.Should().Be(HttpStatusCode.OK);
        response.Headers.GetValues("Access-Control-Allow-Origin").Should().Equal("*");
        (await response.Content.ReadAsStringAsync()).Should().StartWith("point,seed,status,run_id,n,");
        (await anyone.GetAsync($"/api/sweeps/{id}/results?format=csv")).StatusCode.Should().Be(HttpStatusCode.NotFound, "the sweep is private");
        // Another format, another sweep, a changed signature, or later: refused.
        (await anyone.GetAsync(link.PathAndQuery.Replace("format=csv", "format=json"))).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await anyone.GetAsync(link.PathAndQuery.Replace("aggregate=run", "aggregate=point"))).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await anyone.GetAsync(link.PathAndQuery.Replace(id.ToString(), Guid.NewGuid().ToString()))).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        var sig = link.PathAndQuery.IndexOf("sig=", StringComparison.Ordinal) + 4;
        var tampered = link.PathAndQuery[..sig] + (link.PathAndQuery[sig] == 'A' ? 'B' : 'A') + link.PathAndQuery[(sig + 1)..];
        (await anyone.GetAsync(tampered)).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        time.Now += TimeSpan.FromMinutes(16);
        (await anyone.GetAsync(link.PathAndQuery)).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        // A run file link's signature isn't a sweep link's.
        var runLink = new Uri(links.Create($"/api/runs/{id}/files/run.json"));
        var query = System.Web.HttpUtility.ParseQueryString(runLink.Query);
        (await anyone.GetAsync($"/api/sweeps/{id}/results?format=csv&aggregate=run&exp={query["exp"]}&sig={query["sig"]}"))
            .StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }

    [PostgresFact]
    public async Task BadResultsParameters_Are400()
    {
        await using var factory = Factory(new FakeCloudRunner(), new InMemoryObjectStorage());
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var id = (await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps",
            new { axes = new { n = new[] { 1 } } })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();

        (await client.GetAsync($"/api/sweeps/{id}/results?format=xml")).StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await client.GetAsync($"/api/sweeps/{id}/results?aggregate=seed")).StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{id}/results")).GetProperty("rows").GetArrayLength().Should().Be(0);
    }

    private static HttpClient Bearer(ChaoxApiFactory factory, string token)
    {
        var client = factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", token);
        return client;
    }
}
