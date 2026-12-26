using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.IntegrationTests.Sweeps;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Agents;
using FluentAssertions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Mcp;

/// <summary>
/// <c>sweep</c>, <c>get_sweep</c> and <c>cancel_sweep</c> on <c>/mcp</c> (C15): a sweep through the same command as the
/// API, run by the scheduler, answered as a SweepResult that matches the contract, and cancelled as the web app cancels
/// one; scopes, workspaces and the running-tools budget as for <c>run_simulation</c>.
/// </summary>
public class McpSweepTests
{
    [PostgresFact]
    public async Task ASweep_IsStarted_ThenFollowedWithGetSweep_UntilItsPointsAreIn()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(new() { ["App:PublicUrl"] = "https://chaox.example.com" }, runner, storage);
        SweepTestSupport.CompleteRuns(factory, runner, storage);
        var mcp = await McpRpc.WithKeyAsync(McpEndpointTests.Client(factory, "https://chaox.example.com"));

        var started = await mcp.StructuredAsync("sweep", new
        {
            code = McpTools.Source, axes = new { n = new[] { 2, 4 } }, seeds = 2, steps = 10, metrics = new[] { "level" }, wait_seconds = 0
        });

        started["status"]!.GetValue<string>().Should().Be("queued");
        (started["total"]!.GetValue<int>(), started["done"]!.GetValue<int>(), started["points_total"]!.GetValue<int>()).Should().Be((4, 0, 2));
        started["points"]!.AsArray().Select(p => p!["n"]!.GetValue<int>()).Should().Equal(0, 0);
        started["url"].Should().BeNull("a scratch sweep has no page");
        var id = Guid.Parse(started["sweep_id"]!.GetValue<string>());
        started["results_url"]!.GetValue<string>().Should().StartWith($"https://chaox.example.com/api/sweeps/{id}/results?format=csv&aggregate=run&exp=");

        var client = McpEndpointTests.Client(factory, "https://chaox.example.com");
        await SweepTestSupport.DriveAsync(factory, client, id);
        var result = await mcp.CallAsync("get_sweep", new { sweep_id = id.ToString() });
        var ended = result["structuredContent"]!.AsObject();
        McpRpc.AssertMatchesOutputSchema("get_sweep", ended);

        ended["status"]!.GetValue<string>().Should().Be("completed");
        (ended["done"]!.GetValue<int>(), ended["failed"]!.GetValue<int>(), ended["running"]!.GetValue<int>()).Should().Be((4, 0, 0));
        var point = ended["points"]![1]!;
        point["params"]!.ToJsonString().Should().Be("""{"n":4}""");
        point["n"]!.GetValue<int>().Should().Be(2);
        point["metrics"]!["level"]!.ToJsonString().Should().Be("""{"n":2,"mean":6,"std":2.8284271247461903,"min":4,"max":8}""");
        var text = result["content"]![0]!["text"]!.GetValue<string>();
        text.Should().StartWith($"Sweep {id}: completed, 4 of 4 runs done (0 without a result, 0 running), 2 points.");
        text.Should().Contain("n=4 (n=2): level 6 ± 2.82843").And.NotContain("sig=", "summaries never carry signed links");

        // The sweep and its runs were started by an agent; its link serves the table.
        (await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{id}")).GetProperty("origin").GetString().Should().Be("mcp");
        var rows = (await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{id}/results")).GetProperty("rows");
        (await client.GetFromJsonAsync<JsonElement>($"/api/runs/{rows[0].GetProperty("runId").GetGuid()}")).GetProperty("origin").GetString().Should().Be("mcp");
        var child = await mcp.StructuredAsync("get_run", new { run_id = rows[0].GetProperty("runId").GetGuid().ToString() });
        child["status"]!.GetValue<string>().Should().Be("completed", "a sweep's runs are read like any run");
        var csv = await factory.CreateClient().GetStringAsync(new Uri(ended["results_url"]!.GetValue<string>()).PathAndQuery);
        csv.Split('\n').Should().HaveCount(6, "a header, four runs and the last line break");
    }

    [PostgresFact]
    public async Task ASweepOfASimulation_LinksToItsPage_AndWaitsForTheEnd()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(new() { ["App:PublicUrl"] = "https://chaox.example.com" }, runner, storage);
        SweepTestSupport.CompleteRuns(factory, runner, storage);
        var client = McpEndpointTests.Client(factory, "https://chaox.example.com");
        var simulation = await client.CreateSimulationIdAsync();
        var mcp = await McpRpc.WithKeyAsync(client);
        // The scheduler isn't a hosted service in tests: drive it while the call waits.
        using var stop = new CancellationTokenSource();
        var driving = Task.Run(async () =>
        {
            while (!stop.IsCancellationRequested)
            {
                await SweepTestSupport.PassAsync(factory);
                await Task.Delay(50);
            }
        });

        var result = await mcp.StructuredAsync("sweep", new { simulation_id = simulation.ToString(), axes = new { n = new[] { 1, 2 } }, wait_seconds = 20 });
        await stop.CancelAsync();
        await driving;

        result["status"]!.GetValue<string>().Should().Be("completed", "the call waited for it");
        var id = result["sweep_id"]!.GetValue<string>();
        result["url"]!.GetValue<string>().Should().Be($"https://chaox.example.com/simulations/{simulation}?sweep={id}");
    }

    [PostgresFact]
    public async Task ASearch_ComesBackBestFirst()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(runner: runner, storage: storage);
        SweepTestSupport.CompleteRuns(factory, runner, storage);
        var client = factory.CreateClient();
        var mcp = await McpRpc.WithKeyAsync(client);

        var started = await mcp.StructuredAsync("sweep", new
        {
            code = McpTools.Source, axes = new { n = new { from = 1, to = 10 } }, mode = "search", samples = 16, sample_seed = 3,
            goal = new { metric = "final", aim = 8 }, steps = 10, wait_seconds = 0
        });
        var id = Guid.Parse(started["sweep_id"]!.GetValue<string>());
        await SweepTestSupport.DriveAsync(factory, client, id);
        var result = await mcp.CallAsync("get_sweep", new { sweep_id = id.ToString() });

        var ended = result["structuredContent"]!.AsObject();
        McpRpc.AssertMatchesOutputSchema("get_sweep", ended);
        var best = ended["points"]![0]!;
        var (n, goal) = (best["params"]!["n"]!.GetValue<int>(), best["goal"]!.GetValue<double>());
        goal.Should().Be(n + 1).And.BeApproximately(8, 1);
        result["content"]![0]!["text"]!.GetValue<string>().Should()
            .Contain($"Search for final near 8: the best try is point {best["point"]} (n={n}) with {goal}.");
    }

    [PostgresFact]
    public async Task BadSweeps_AreToolErrors_ThatSayWhatToFix()
    {
        await using var factory = McpEndpointTests.McpFactory();
        factory.Plan = TestClaims.Limited("max_sweep_runs", 200);
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());

        var unknown = await mcp.ErrorAsync("sweep", new { code = McpTools.Source, axes = new { beta = new[] { 1 } } });
        var grid = await mcp.ErrorAsync("sweep", new { code = McpTools.Source, axes = new { n = new[] { 1 } }, sample_seed = 3 });
        var tooMany = await mcp.ErrorAsync("sweep", new { code = McpTools.Source, axes = new { n = Enumerable.Range(1, 10).ToArray() }, seeds = 21 });
        var neither = await mcp.ErrorAsync("sweep", new { axes = new { n = new[] { 1 } } });
        var shape = await mcp.ErrorAsync("sweep", new { code = McpTools.Source, axes = new { n = new { from = 1 } } });
        var missing = await mcp.ErrorAsync("get_sweep", new { sweep_id = Guid.NewGuid().ToString() });
        var malformed = await mcp.ErrorAsync("get_sweep", new { sweep_id = "not-a-sweep" });

        unknown["code"]!.GetValue<string>().Should().Be("invalid-input");
        unknown["message"]!.GetValue<string>().Should().Be("The simulation has no parameter beta (it has n).");
        unknown["detail"]![0]!.GetValue<string>().Should().Be("axes.beta: The simulation has no parameter beta (it has n).");
        grid["message"]!.GetValue<string>().Should().Be("sample_seed is for mode random or search.");
        grid["detail"]![0]!.GetValue<string>().Should().StartWith("sample_seed: ");
        tooMany["code"]!.GetValue<string>().Should().Be("limit-reached");
        tooMany["detail"]!.ToJsonString().Should().Be("""{"limit":"max_sweep_runs","max":200}""");
        neither["code"]!.GetValue<string>().Should().Be("invalid-input");
        shape["code"]!.GetValue<string>().Should().Be("invalid-input", "the input schema needs from and to");
        missing["code"]!.GetValue<string>().Should().Be("not-found");
        malformed["code"]!.GetValue<string>().Should().Be("not-found");
    }

    [PostgresFact]
    public async Task Sweep_TakesFromTheRunningToolsBudget()
    {
        ChaoxTools.RunningTools.Should().Contain("sweep").And.NotContain("get_sweep");
        await using var factory = McpEndpointTests.McpFactory();
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());

        await McpEndpointTests.UseUpRunningToolsAsync(mcp);
        var limited = await mcp.ErrorAsync("sweep", new { code = McpTools.Source, axes = new { n = new[] { 1 } }, wait_seconds = 0 });

        limited["code"]!.GetValue<string>().Should().Be("unavailable");
        limited["detail"]!["retry_after_seconds"]!.GetValue<int>().Should().BePositive();
    }

    [PostgresFact]
    public async Task AToken_SweepsOnlyInItsWorkspace_AndReadsOnlySweepsItMay()
    {
        var runner = new FakeCloudRunner();
        await using var factory = ApiKeyTests.OidcFactory(runner, new() { ["App:PublicUrl"] = "https://chaox.example.com" });
        var ada = factory.SignedIn("user|ada", TestClaims.Team("owner"));
        var bob = factory.SignedIn("user|bob");
        var personal = await ada.PersonalSlugAsync();
        const string team = "lab";
        var scoped = Mcp(factory, await ApiKeyTests.MakeKeyAsync(ada, ["read", "run"], null, team));
        var bobs = Mcp(factory, await ApiKeyTests.MakeKeyAsync(bob, "read", "run"));

        var inTeam = await scoped.StructuredAsync("sweep", new { code = McpTools.Source, axes = new { n = new[] { 1 } }, wait_seconds = 0 });
        var elsewhere = await scoped.ErrorAsync("sweep", new { code = McpTools.Source, axes = new { n = new[] { 1 } }, workspace = personal });
        var notBobs = await bobs.ErrorAsync("get_sweep", new { sweep_id = inTeam["sweep_id"]!.GetValue<string>() });

        (await ada.GetFromJsonAsync<JsonElement>($"/api/sweeps/{inTeam["sweep_id"]}")).GetProperty("workspaceId").GetGuid().Should()
            .NotBe(Guid.Empty);
        (await ada.GetItemsAsync($"/api/workspaces/{team}/sweeps?scratch=true")).GetArrayLength().Should().Be(1);
        elsewhere["code"]!.GetValue<string>().Should().Be("forbidden");
        notBobs["code"]!.GetValue<string>().Should().Be("not-found");
        (await scoped.StructuredAsync("get_sweep", new { sweep_id = inTeam["sweep_id"]!.GetValue<string>() }))["status"]!
            .GetValue<string>().Should().Be("queued");
    }

    [PostgresFact]
    public async Task CancelSweep_StopsItsRuns_StartsNoMore_AndChangesNothingTheSecondTime()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(
            new() { ["App:PublicUrl"] = "https://chaox.example.com", ["Runs:Sweeps:MaxConcurrentRuns"] = "2" }, runner, storage);
        var client = McpEndpointTests.Client(factory, "https://chaox.example.com");
        var mcp = await McpRpc.WithKeyAsync(client);
        var started = await mcp.StructuredAsync("sweep", new { code = McpTools.Source, axes = new { n = Enumerable.Range(1, 6).ToArray() }, wait_seconds = 0 });
        var id = Guid.Parse(started["sweep_id"]!.GetValue<string>());
        await SweepTestSupport.PassAsync(factory);
        runner.Submissions.Should().Be(2, "two runs go, and never end on their own here");

        using var stop = new CancellationTokenSource();
        var driving = DriveSchedulerAsync(factory, stop.Token);
        var result = await mcp.CallAsync("cancel_sweep", new { sweep_id = id.ToString() });
        var again = await mcp.CallAsync("cancel_sweep", new { sweep_id = id.ToString() });
        await stop.CancelAsync();
        await driving;

        var canceled = result["structuredContent"]!.AsObject();
        McpRpc.AssertMatchesOutputSchema("cancel_sweep", canceled);
        canceled["status"]!.GetValue<string>().Should().Be("canceled");
        (canceled["total"]!.GetValue<int>(), canceled["done"]!.GetValue<int>(), canceled["failed"]!.GetValue<int>(), canceled["running"]!.GetValue<int>())
            .Should().Be((6, 2, 2, 0), "the call waited for the stopped runs to be recorded; they have no result");
        runner.CancelledRuns.Should().HaveCount(2);
        result["content"]![0]!["text"]!.GetValue<string>().Should().StartWith($"Cancelled sweep {id}: no more of its runs start");
        again["structuredContent"]!["status"]!.GetValue<string>().Should().Be("canceled");
        again["content"]![0]!["text"]!.GetValue<string>().Should().StartWith($"Sweep {id} had ended already (canceled); cancelling it changed nothing.");
        await SweepTestSupport.PassAsync(factory);
        runner.Submissions.Should().Be(2, "no more of its runs start");
        (await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{id}")).GetProperty("status").GetString().Should().Be("canceled");
    }

    [PostgresFact]
    public async Task CancellingASweepThatCompleted_KeepsItCompleted()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(new() { ["App:PublicUrl"] = "https://chaox.example.com" }, runner, storage);
        SweepTestSupport.CompleteRuns(factory, runner, storage);
        var client = McpEndpointTests.Client(factory, "https://chaox.example.com");
        var mcp = await McpRpc.WithKeyAsync(client);
        var id = Guid.Parse((await mcp.StructuredAsync("sweep", new { code = McpTools.Source, axes = new { n = new[] { 1, 2 } }, wait_seconds = 0 }))
            ["sweep_id"]!.GetValue<string>());
        await SweepTestSupport.DriveAsync(factory, client, id);

        var result = await mcp.CallAsync("cancel_sweep", new { sweep_id = id.ToString() });

        var sweep = result["structuredContent"]!.AsObject();
        McpRpc.AssertMatchesOutputSchema("cancel_sweep", sweep);
        (sweep["status"]!.GetValue<string>(), sweep["done"]!.GetValue<int>(), sweep["failed"]!.GetValue<int>()).Should().Be(("completed", 2, 0));
        sweep["points"]![1]!["n"]!.GetValue<int>().Should().Be(1, "its results are all there");
        result["content"]![0]!["text"]!.GetValue<string>().Should().StartWith($"Sweep {id} had ended already (completed)");
        runner.CancelledRuns.Should().BeEmpty();
    }

    [PostgresFact]
    public async Task CancelSweep_NeedsTheRunScope_AnEditor_AndTheTokensWorkspace()
    {
        var runner = new FakeCloudRunner();
        await using var factory = ApiKeyTests.OidcFactory(runner, new() { ["App:PublicUrl"] = "https://chaox.example.com" });
        var ada = factory.SignedIn("user|ada", TestClaims.Team("owner"));
        var vera = factory.SignedIn("user|vera", TestClaims.Team("viewer"));
        var bob = factory.SignedIn("user|bob");
        const string team = "lab";
        var inTeam = Mcp(factory, await ApiKeyTests.MakeKeyAsync(ada, ["read", "run"], null, team));
        var sweepId = (await inTeam.StructuredAsync("sweep", new { code = McpTools.Source, axes = new { n = new[] { 1 } }, wait_seconds = 0 }))
            ["sweep_id"]!.GetValue<string>();
        var personal = (await ada.GetFromJsonAsync<JsonElement>("/api/workspaces")).EnumerateArray()
            .Single(w => w.GetProperty("slug").GetString() != team).GetProperty("slug").GetString()!;

        var readOnly = await Mcp(factory, await ApiKeyTests.MakeKeyAsync(ada, ["read"], null, team)).ErrorAsync("cancel_sweep", new { sweep_id = sweepId });
        var viewer = await Mcp(factory, await ApiKeyTests.KeyOfAMemberNowAViewerAsync(factory)).ErrorAsync("cancel_sweep", new { sweep_id = sweepId });
        var outsider = await Mcp(factory, await ApiKeyTests.MakeKeyAsync(bob, "read", "run")).ErrorAsync("cancel_sweep", new { sweep_id = sweepId });
        var otherWorkspace = await Mcp(factory, await ApiKeyTests.MakeKeyAsync(ada, ["read", "run"], null, personal))
            .ErrorAsync("cancel_sweep", new { sweep_id = sweepId });
        var unknown = await inTeam.ErrorAsync("cancel_sweep", new { sweep_id = Guid.NewGuid().ToString() });
        var malformed = await inTeam.ErrorAsync("cancel_sweep", new { sweep_id = "not-a-sweep" });

        readOnly["code"]!.GetValue<string>().Should().Be("forbidden");
        readOnly["message"]!.GetValue<string>().Should().Contain("'run' scope");
        viewer["code"]!.GetValue<string>().Should().Be("forbidden", "a Viewer reads the sweep but can't change it");
        outsider["code"]!.GetValue<string>().Should().Be("not-found");
        otherWorkspace["code"]!.GetValue<string>().Should().Be("not-found", "a token for another workspace reads it as anyone would");
        unknown["code"]!.GetValue<string>().Should().Be("not-found");
        malformed["code"]!.GetValue<string>().Should().Be("not-found");
        (await ada.GetFromJsonAsync<JsonElement>($"/api/sweeps/{sweepId}")).GetProperty("status").GetString().Should().Be("queued", "nothing cancelled it");

        // A public release does not share the workspace's experiments or current draft.
        var gallery = await ada.CreateSimulationIdAsync(McpTools.Source, isPublic: true);
        (await ada.PostAsync($"/api/simulations/{gallery}/versions", null)).EnsureSuccessStatusCode();
        var open = (await (await ada.PostAsJsonAsync($"/api/simulations/{gallery}/sweeps", new { axes = new { n = new[] { 1 } } }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid().ToString();
        var bobs = Mcp(factory, await ApiKeyTests.MakeKeyAsync(bob, "read", "run"));
        foreach (var reader in new[] { inTeam, bobs })
        {
            (await reader.StructuredAsync("get_simulation", new { simulation_id = gallery }))["version"]!.GetValue<int>().Should().Be(1);
            (await reader.ErrorAsync("get_simulation", new { simulation_id = gallery, version = 2 }))["code"]!.GetValue<string>().Should().Be("not-found");
            (await reader.ErrorAsync("get_sweep", new { sweep_id = open }))["code"]!.GetValue<string>().Should().Be("not-found");
            (await reader.ErrorAsync("cancel_sweep", new { sweep_id = open }))["code"]!.GetValue<string>().Should().Be("not-found");
        }
        (await ada.GetFromJsonAsync<JsonElement>($"/api/sweeps/{open}")).GetProperty("status").GetString().Should().Be("queued");
        (await inTeam.StructuredAsync("cancel_sweep", new { sweep_id = sweepId }))["status"]!.GetValue<string>().Should().Be("canceled");
        ChaoxTools.RunningTools.Should().NotContain("cancel_sweep", "cancelling runs no code");
        ChaoxTools.ScopeOf("cancel_sweep").Should().Be("run");
    }

    /// <summary>Scheduler passes every 50 ms until <paramref name="stop"/>: the hosted service doesn't run in tests.</summary>
    private static Task DriveSchedulerAsync(ChaoxApiFactory factory, CancellationToken stop) => Task.Run(async () =>
    {
        while (!stop.IsCancellationRequested)
        {
            await SweepTestSupport.PassAsync(factory);
            await Task.Delay(50, CancellationToken.None);
        }
    }, CancellationToken.None);

    private static McpRpc Mcp(ChaoxApiFactory factory, string bearer)
    {
        var client = McpEndpointTests.Client(factory, "https://chaox.example.com");
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", bearer);
        return new McpRpc(client);
    }
}
