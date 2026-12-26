using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Api.IntegrationTests.DataFiles;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Agents;
using Chaox.Application.Runs;
using Chaox.Infrastructure.Database;
using FluentAssertions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Mcp;

/// <summary>
/// Every C12 tool through <c>/mcp</c> with a fake cloudrunner and in-memory storage, as the local user. Each result is
/// checked against its tool's <c>outputSchema</c> (<see cref="McpRpc.StructuredAsync"/>), each error against the error
/// shape; runs go through the app's run creation, so they are metered, limited and recorded with origin <c>mcp</c>.
/// </summary>
public class McpToolsTests
{
    [PostgresFact]
    public async Task InspectMetric_UsesEveryRowEvenWhenThePreviewIsTruncated_AndFailsClosed()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(runner: runner, storage: storage);
        McpTools.CompleteRuns(factory, runner, storage, metricRows: 12000);
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());
        var id = (await mcp.StructuredAsync("run_simulation", new { code = McpTools.Source }))["run_id"]!.GetValue<string>();
        var (result, text) = await mcp.TextAsync("inspect_metric",
            new { run_id = id, metric = "x", from_step = 2, to_step = 11_197, threshold = 6738.5, max_points = 2 });
        result["rows"]!.GetValue<int>().Should().Be(11_196);
        result["missing"]!.GetValue<int>().Should().Be(1);
        result["truncated"]!.GetValue<bool>().Should().BeTrue();
        result["points"]![1]!["value"].Should().BeNull();
        result["min"]!["value"]!.GetValue<double>().Should().Be(2);
        result["max"]!["step"]!.GetValue<int>().Should().Be(11197);
        var hit = result["first_match"]!;
        hit["step"]!.GetValue<int>().Should().Be(6739);
        hit["t"]!.GetValue<double>().Should().Be(3369.5);
        hit["url"]!.GetValue<string>().Should().EndWith($"/agent-runs?run={id}&step=6739&metric=x");
        text.Should().NotContain("sig=").And.NotContain("exp=");
        var gap = await mcp.StructuredAsync("inspect_metric", new { run_id = id, metric = "y", from_step = 3, to_step = 3 });
        gap["rows"]!.GetValue<int>().Should().Be(0);
        gap["min"].Should().BeNull();
        (await mcp.ErrorAsync("inspect_metric", new { run_id = id, metric = "x", to_step = 12001 }))["code"]!.GetValue<string>()
            .Should().Be("invalid-input");
        (await mcp.ErrorAsync("inspect_metric", new { run_id = Guid.NewGuid(), metric = "x" }))["code"]!.GetValue<string>()
            .Should().Be("not-found");
        var key = $"s3://chaox/runs/{id}/metrics.csv";
        var bytes = storage.Objects[key].Bytes;
        // Losing just the last digit and LF leaves the same number of rows and a plausible number.
        byte[] bareCr = [.. bytes[..^2], 13, .. bytes[^2..]];
        foreach (var corrupt in new[] { bytes[..^2], bareCr, "step,t,name,value\n1,1,x,12\n"u8.ToArray() })
        {
            storage.Objects[key] = (corrupt, "text/csv");
            (await mcp.ErrorAsync("inspect_metric", new { run_id = id, metric = "x" }))["code"]!.GetValue<string>()
                .Should().Be("unavailable");
        }
    }

    [PostgresFact]
    public async Task GetGuide_ReturnsTheWholeGuide_OrOneTopic()
    {
        await using var factory = McpEndpointTests.McpFactory();
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());

        var overview = await mcp.StructuredAsync("get_guide");
        var channels = await mcp.StructuredAsync("get_guide", new { topic = "channels" });

        overview["topic"]!.GetValue<string>().Should().Be("overview");
        overview["text"]!.GetValue<string>().Should().Be(McpRpc.Contract.Value.Guide);
        overview["chaox"]!.GetValue<string>().Should().Be(McpRpc.Contract.Value.RuntimeVersion);
        channels["text"]!.GetValue<string>().Should().StartWith("## Channels\n");
    }

    [PostgresFact]
    public async Task SearchExamples_FindsByWords_AndListsWithoutAQuery()
    {
        await using var factory = McpEndpointTests.McpFactory();
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());

        var queue = (await mcp.StructuredAsync("search_examples", new { query = "simpy queue" }))["examples"]!.AsArray();
        var listed = (await mcp.StructuredAsync("search_examples"))["examples"]!.AsArray();
        var three = (await mcp.StructuredAsync("search_examples", new { limit = 3 }))["examples"]!.AsArray();
        var none = (await mcp.StructuredAsync("search_examples", new { query = "quantum chromodynamics" }))["examples"]!.AsArray();

        queue[0]!["id"]!.GetValue<string>().Should().Be("bank_queue");
        queue[0]!["packages"]!.AsArray().Select(p => p!.GetValue<string>()).Should().Contain("simpy");
        queue[0]!["code"]!.GetValue<string>().Should().Contain("import simpy");
        listed.Should().HaveCount(5);
        three.Should().HaveCount(3);
        none.Should().BeEmpty();
        (await mcp.ErrorAsync("search_examples", new { limit = 21 }))["code"]!.GetValue<string>().Should().Be("invalid-input");
        queue[0]!["data_files"]!.AsArray().Should().BeEmpty();
    }

    [PostgresFact]
    public async Task SearchExamples_GivesAnExampleThatReadsADataFile_TheFile()
    {
        await using var factory = McpEndpointTests.McpFactory();
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());

        var result = await mcp.CallAsync("search_examples", new { query = "migration cities" });

        var example = result["structuredContent"]!["examples"]![0]!;
        example["id"]!.GetValue<string>().Should().Be("migration");
        // The embedded file (AgentContentTests compares it with runtime/examples/data/cities.csv).
        var cities = McpRpc.Contract.Value.Examples.Single(e => e.Id == "migration").DataFiles.Single().Content;
        cities.Should().NotBeEmpty();
        example["data_files"]!.ToJsonString().Should().Be(new JsonArray(new JsonObject
        {
            ["name"] = "cities.csv", ["size"] = cities.Length, ["text"] = System.Text.Encoding.UTF8.GetString(cities)
        }).ToJsonString());
        // The text content carries the payload too (for clients that pass only the text to the model): the file and the code.
        var text = result["content"]![0]!["text"]!.GetValue<string>();
        text.Should().StartWith("## Migration between cities");
        text.Should().Contain("It reads data files (cities.csv): save it, then put_data_file each one before you run it.");
        text.Should().Contain($"cities.csv ({cities.Length} bytes):\n```text\n{System.Text.Encoding.UTF8.GetString(cities).TrimEnd('\n')}\n```");
        text.Should().Contain("```python\n" + example["code"]!.GetValue<string>().TrimEnd('\n') + "\n```");
    }

    [PostgresFact]
    public async Task CheckSimulation_ReturnsTheC5Result_FromTheServerCheck()
    {
        var runner = new FakeCloudRunner();
        await using var factory = McpEndpointTests.McpFactory(runner: runner);
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());

        var check = await mcp.StructuredAsync("check_simulation", new { code = McpTools.Source, @params = new { n = 3 } });

        check["ok"]!.GetValue<bool>().Should().BeTrue();
        check["params"]![0]!["name"]!.GetValue<string>().Should().Be("n");
        runner.Checks.Single().Source.Should().Be(McpTools.Source);
        runner.Checks.Single().ParamsJson.Should().Be("""{"n":3}""");
    }

    [PostgresFact]
    public async Task CheckSimulation_ThatTimesOut_IsAFailedCheckInTheContractsShape()
    {
        var runner = new FakeCloudRunner { CheckResponse = _ => throw new CheckTimedOutException() };
        await using var factory = McpEndpointTests.McpFactory(runner: runner);
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());

        var check = await mcp.StructuredAsync("check_simulation", new { code = McpTools.Source });

        check["ok"]!.GetValue<bool>().Should().BeFalse();
        check["problems"]![0]!["phase"]!.GetValue<string>().Should().Be("limit");
        check["timedOut"]!.GetValue<bool>().Should().BeTrue();
    }

    [PostgresFact]
    public async Task InstanceSwitchDisablesExecutionButPreservesCancellationAndReadTools()
    {
        var runner = new FakeCloudRunner();
        await using var factory = McpEndpointTests.McpFactory(new()
        {
            ["Features:execution"] = "false"
        }, runner);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var config = await client.GetFromJsonAsync<JsonElement>("/api/config");
        config.GetProperty("settings").GetProperty("runs").GetProperty("onServer").GetBoolean().Should().BeFalse();
        foreach (var action in new[] { "runs", "check", "sweeps" })
        {
            using var response = await client.PostAsJsonAsync($"/api/simulations/{simulation}/{action}",
                new { kind = "quick", axes = new { n = new[] { 1 } } });
            response.StatusCode.Should().Be(HttpStatusCode.NotFound);
        }
        var mcp = await McpRpc.WithKeyAsync(client);
        var names = (await mcp.ResultAsync("tools/list"))["tools"]!.AsArray()
            .Select(tool => tool!["name"]!.GetValue<string>()).ToArray();
        names.Should().Contain(["get_run", "cancel_sweep"]);
        names.Should().NotContain(["check_simulation", "run_simulation", "sweep"]);
        var error = await mcp.ErrorAsync("run_simulation", new { code = McpTools.Source });
        error["code"]!.GetValue<string>().Should().Be("unavailable");
    }

    [PostgresFact]
    public async Task CodeOver256KB_IsTooLarge_AndNoServerRuns_IsUnavailable()
    {
        await using var factory = McpEndpointTests.McpFactory();
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());
        await using var noRunner = new ChaoxApiFactory();
        var offline = await McpRpc.WithKeyAsync(noRunner.CreateClient());

        var big = await mcp.ErrorAsync("check_simulation", new { code = "x = 1\n" + new string('#', 262_144) });
        var unavailable = await offline.ErrorAsync("run_simulation", new { code = McpTools.Source });

        big["code"]!.GetValue<string>().Should().Be("too-large");
        big["message"]!.GetValue<string>().Should().Contain("at most 262144");
        unavailable["code"]!.GetValue<string>().Should().Be("unavailable");
        unavailable["message"]!.GetValue<string>().Should().Contain("Server runs are disabled");
    }

    [PostgresFact]
    public async Task RunSimulation_WithCode_IsAScratchRun_WithTheResultTheContractDescribes()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(runner: runner, storage: storage);
        McpTools.CompleteRuns(factory, runner, storage);
        var client = factory.CreateClient();
        var mcp = await McpRpc.WithKeyAsync(client);

        var result = await mcp.StructuredAsync("run_simulation", new { code = McpTools.Source, seed = 7, steps = 150, @params = new { n = 10 } });

        result["status"]!.GetValue<string>().Should().Be("completed");
        result["kind"]!.GetValue<string>().Should().Be("quick");
        result["simulation_id"].Should().BeNull();
        result["url"]!.GetValue<string>().Should().StartWith("http://localhost:8080/w/").And.EndWith($"/agent-runs?run={result["run_id"]}");
        result["seed"]!.GetValue<long>().Should().Be(7);
        result["steps"]!.GetValue<int>().Should().Be(150);
        result["steps_completed"]!.GetValue<int>().Should().Be(150);
        result["t"]!.GetValue<double>().Should().Be(75);
        result["duration_seconds"]!.GetValue<double>().Should().Be(2.5);
        result["summary"]!["x"]!.GetValue<double>().Should().Be(1.5);
        JsonNode.DeepEquals(result["params"], JsonNode.Parse("""{"n": 10}""")).Should().BeTrue();
        result["channels"]!["order"]!.AsArray().Select(n => n!.GetValue<string>()).Should().Equal("x", "y");
        result["channels"]!["items"]!["x"]!.AsObject().Select(p => p.Key).Should().Equal("kind", "group", "unit");

        // x: 150 rows (one null) downsampled to the rows at round(i * 149 / 99); y: 75 rows, all kept.
        var x = result["metrics"]!["x"]!;
        var points = x["points"]!.AsArray();
        points.Should().HaveCount(100);
        points.Select(p => p![0]!.GetValue<long>()).Should().Equal(
            Enumerable.Range(0, 100).Select(i => (long)Math.Round(i * 149.0 / 99, MidpointRounding.ToEven)));
        points.Single(p => p![0]!.GetValue<long>() == 3)![1].Should().BeNull("a null value stays in the points");
        x["last"]!.GetValue<double>().Should().Be(149);
        x["min"]!.GetValue<double>().Should().Be(0);
        x["max"]!.GetValue<double>().Should().Be(149);
        x["mean"]!.GetValue<double>().Should().BeApproximately((Enumerable.Range(0, 150).Sum() - 3) / 149.0, 1e-9);
        result["metrics"]!["y"]!["points"]!.AsArray().Should().HaveCount(75);

        var tail = result["logs_tail"]!.AsArray();
        tail.Should().HaveCount(20);
        tail[0]!["message"]!.GetValue<string>().Should().Be("entry 10");
        tail[^1]!["message"]!.GetValue<string>().Should().Be("entry 29");

        var files = result["recording"]!["files"]!.AsObject();
        files.Select(f => f.Key).Should().BeEquivalentTo("run.json", "sim.py", "frames/000000.cxf.gz", "metrics.csv", "logs.jsonl");
        var runId = result["run_id"]!.GetValue<string>();
        files["run.json"]!.GetValue<string>().Should().StartWith($"http://localhost:8080/api/runs/{runId}/files/run.json?exp=");
        // The link works without credentials, from any page.
        var signed = await client.GetAsync(new Uri(files["metrics.csv"]!.GetValue<string>()).PathAndQuery);
        signed.StatusCode.Should().Be(HttpStatusCode.OK);
        signed.Headers.GetValues("Access-Control-Allow-Origin").Should().Equal("*");

        // The run is an ordinary run of the workspace: a scratch run, started over MCP.
        var run = await client.GetFromJsonAsync<JsonElement>($"/api/runs/{runId}");
        run.GetProperty("origin").GetString().Should().Be("mcp");
        run.GetProperty("simulationId").ValueKind.Should().Be(JsonValueKind.Null);
        runner.Submitted.Single().Value.Source.Should().Be(McpTools.Source);
        var slug = await client.PersonalSlugAsync();
        (await client.GetItemsAsync($"/api/workspaces/{slug}/runs?scratch=true")).GetArrayLength().Should().Be(1);
    }

    [PostgresFact]
    public async Task RunSimulation_OfASavedSimulation_RecordsItsVersion_AndLinksToTheRun()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(runner: runner, storage: storage);
        McpTools.CompleteRuns(factory, runner, storage);
        var client = factory.CreateClient();
        var mcp = await McpRpc.WithKeyAsync(client);
        var simulation = await client.CreateSimulationIdAsync(McpTools.Source);

        var saved = await mcp.StructuredAsync("run_simulation", new { simulation_id = simulation.ToString() });
        var draft = await mcp.StructuredAsync("run_simulation", new { simulation_id = simulation.ToString(), code = McpTools.Source + "\n# draft\n" });
        var noVersion = await mcp.ErrorAsync("run_simulation", new { simulation_id = simulation.ToString(), version = 4 });
        var neither = await mcp.ErrorAsync("run_simulation", new { seed = 1 });
        var unknown = await mcp.ErrorAsync("run_simulation", new { simulation_id = "not-an-id" });
        var wrongWorkspace = await mcp.ErrorAsync("run_simulation", new { simulation_id = simulation.ToString(), workspace = "elsewhere" });

        saved["simulation_id"]!.GetValue<string>().Should().Be(simulation.ToString());
        saved["url"]!.GetValue<string>().Should().Be($"http://localhost:8080/simulations/{simulation}?run={saved["run_id"]}");
        var savedRun = await client.GetFromJsonAsync<JsonElement>($"/api/runs/{saved["run_id"]}");
        savedRun.GetProperty("simulationVersionId").ValueKind.Should().Be(JsonValueKind.String);
        var draftRun = await client.GetFromJsonAsync<JsonElement>($"/api/runs/{draft["run_id"]}");
        draftRun.GetProperty("simulationVersionId").ValueKind.Should().Be(JsonValueKind.Null, "unsaved code isn't the version");
        noVersion["code"]!.GetValue<string>().Should().Be("not-found");
        neither["code"]!.GetValue<string>().Should().Be("invalid-input");
        unknown["code"]!.GetValue<string>().Should().Be("not-found");
        wrongWorkspace["code"]!.GetValue<string>().Should().Be("invalid-input");
    }

    [PostgresFact]
    public async Task ARunStillGoing_IsQueuedOrRunning_AndGetRunWaitsForIt()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(runner: runner, storage: storage);
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());

        var started = await mcp.StructuredAsync("run_simulation", new { code = McpTools.Source, kind = "batch", wait_seconds = 0 });
        var runId = Guid.Parse(started["run_id"]!.GetValue<string>());
        var going = await mcp.StructuredAsync("get_run", new { run_id = runId.ToString() });
        _ = Task.Run(async () =>
        {
            await Task.Delay(300);
            McpTools.PutRecording(storage, runId);
            await Callbacks.PostAsync(factory.CreateClient(), runId, new
            {
                runId, status = "completed", stepsCompleted = 150, durationSeconds = 1, outputUri = $"s3://chaox/runs/{runId}"
            });
        });
        var ended = await mcp.StructuredAsync("get_run", new { run_id = runId.ToString(), wait_seconds = 10 });

        started["status"]!.GetValue<string>().Should().Be("queued");
        started["kind"]!.GetValue<string>().Should().Be("batch");
        started["recording"].Should().BeNull();
        started["metrics"]!.AsObject().Should().BeEmpty();
        going["status"]!.GetValue<string>().Should().Be("queued");
        ended["status"]!.GetValue<string>().Should().Be("completed");
        ended["recording"]!["files"]!["run.json"].Should().NotBeNull();
        (await mcp.ErrorAsync("get_run", new { run_id = Guid.NewGuid().ToString() }))["code"]!.GetValue<string>().Should().Be("not-found");
    }

    [PostgresFact]
    public async Task GetRunData_FiltersAndFormats_AndLinksToDataTooLargeToSend()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(runner: runner, storage: storage);
        McpTools.CompleteRuns(factory, runner, storage, metricRows: 12_000);
        var client = factory.CreateClient();
        var mcp = await McpRpc.WithKeyAsync(client);
        var run = (await mcp.StructuredAsync("run_simulation", new { code = McpTools.Source }))["run_id"]!.GetValue<string>();

        var (csv, csvText) = await mcp.TextAsync("get_run_data", new { run_id = run, what = "metrics", names = new[] { "y" }, every = 1000, max_rows = 5 });
        var (json, jsonText) = await mcp.TextAsync("get_run_data", new { run_id = run, what = "metrics", names = new[] { "x" }, every = 5000, format = "json" });
        var logs = await mcp.StructuredAsync("get_run_data", new { run_id = run, what = "logs", every = 10 });
        var (big, bigText) = await mcp.TextAsync("get_run_data", new { run_id = run, what = "metrics", max_rows = 100_000 });

        // The data comes in the text content too, as it is; a link never does.
        csvText.Should().Be("5 metric rows as csv (truncated at max_rows):\n" + csv["data"]!.GetValue<string>());
        JsonNode.DeepEquals(JsonNode.Parse(jsonText[(jsonText.IndexOf('\n') + 1)..]), json["data"]).Should().BeTrue(jsonText);
        bigText.Should().Contain("too large to send inline").And.NotContain("/api/runs/");

        csv["format"]!.GetValue<string>().Should().Be("csv");
        csv["rows"]!.GetValue<int>().Should().Be(5);
        csv["truncated"]!.GetValue<bool>().Should().BeTrue();
        csv["data"]!.GetValue<string>().Should().Be("step,t,name,value\n0,0,y,0\n1000,500,y,10000\n2000,1000,y,20000\n3000,1500,y,30000\n4000,2000,y,40000\n");
        JsonNode.DeepEquals(json["data"], JsonNode.Parse("""
            [{"step": 0, "t": 0, "name": "x", "value": 0}, {"step": 5000, "t": 2500, "name": "x", "value": 5000},
             {"step": 10000, "t": 5000, "name": "x", "value": 10000}]
            """)).Should().BeTrue(json["data"]!.ToJsonString());
        json["truncated"]!.GetValue<bool>().Should().BeFalse();
        logs["data"]!.GetValue<string>().Should().Be("step,t,level,message\n0,0,info,entry 0\n10,5,info,entry 10\n20,10,info,entry 20\n");

        big["rows"]!.GetValue<int>().Should().Be(18_000);
        big["truncated"]!.GetValue<bool>().Should().BeFalse();
        big.ContainsKey("data").Should().BeFalse();
        var link = new Uri(big["download_url"]!.GetValue<string>());
        link.AbsolutePath.Should().Be($"/api/runs/{run}/data");
        link.Query.Should().StartWith("?what=metrics&every=1&format=csv&max_rows=100000&exp=");
        storage.Objects.Keys.Should().NotContain(k => !k.EndsWith("run.json") && !k.EndsWith("sim.py") && !k.EndsWith("metrics.csv") &&
                                                         !k.EndsWith("logs.jsonl") && !k.Contains("/frames/"), "nothing is written for a link");

        // The link streams the same rows, to anyone holding it, and covers every parameter.
        var download = await factory.CreateClient().GetAsync(link.PathAndQuery);
        download.StatusCode.Should().Be(HttpStatusCode.OK);
        download.Content.Headers.ContentType!.MediaType.Should().Be("text/csv");
        download.Headers.CacheControl!.NoCache.Should().BeTrue("an expired capability must not reuse a cached export");
        download.Headers.GetValues("Access-Control-Allow-Origin").Should().Equal("*");
        download.Content.Headers.ContentDisposition!.ToString().Should().Be("attachment; filename=\"metrics.csv\"");
        var text = await download.Content.ReadAsStringAsync();
        text.Split('\n', StringSplitOptions.RemoveEmptyEntries).Should().HaveCount(18_001);
        text.Should().StartWith("step,t,name,value\n0,0,x,0\n0,0,y,0\n");
        foreach (var widened in new[]
                 {
                     link.PathAndQuery.Replace("max_rows=100000", "max_rows=99999"),
                     link.PathAndQuery.Replace("what=metrics", "what=logs"),
                     link.PathAndQuery.Replace("every=1&", "every=2&"),
                     link.PathAndQuery.Replace("format=csv", "format=json"),
                     link.PathAndQuery.Replace("what=metrics&", "what=metrics&names=x&"),
                     link.PathAndQuery.Replace($"/runs/{run}/", $"/runs/{Guid.NewGuid()}/")
                 })
            (await factory.CreateClient().GetAsync(widened)).StatusCode.Should().Be(HttpStatusCode.Forbidden, widened);

        var bigJson = await mcp.StructuredAsync("get_run_data", new { run_id = run, what = "metrics", names = new[] { "x" }, format = "json", max_rows = 20_000 });
        var jsonLink = new Uri(bigJson["download_url"]!.GetValue<string>());
        jsonLink.Query.Should().StartWith("?what=metrics&names=x&every=1&format=json&max_rows=20000&exp=");
        var rows = JsonNode.Parse(await (await factory.CreateClient().GetAsync(jsonLink.PathAndQuery)).Content.ReadAsStringAsync())!.AsArray();
        rows.Should().HaveCount(12_000);
        rows[3]!["value"].Should().BeNull("step 3's value is null");
    }

    [PostgresFact]
    public async Task ANamedRun_CarriesItsName_InGetRunAndCompareRuns()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(runner: runner, storage: storage);
        McpTools.CompleteRuns(factory, runner, storage);
        var client = factory.CreateClient();
        var mcp = await McpRpc.WithKeyAsync(client);
        var first = (await mcp.StructuredAsync("run_simulation", new { code = McpTools.Source, seed = 1 }))["run_id"]!.GetValue<string>();
        var second = (await mcp.StructuredAsync("run_simulation", new { code = McpTools.Source, seed = 2 }))["run_id"]!.GetValue<string>();
        (await mcp.StructuredAsync("get_run", new { run_id = first })).AsObject().ContainsKey("name").Should().BeFalse("nobody named it yet");

        // A member names the agent's run in the web app.
        (await client.PatchAsJsonAsync($"/api/runs/{first}", new { name = "Seed one", note = "Not shown to agents" })).EnsureSuccessStatusCode();

        var (named, text) = await mcp.TextAsync("get_run", new { run_id = first });
        named["name"]!.GetValue<string>().Should().Be("Seed one");
        named.AsObject().ContainsKey("note").Should().BeFalse();
        text.Should().StartWith($"Run {first} (\"Seed one\") completed");
        var compared = await mcp.StructuredAsync("compare_runs", new { run_ids = new[] { first, second } });
        compared["runs"]![0]!["name"]!.GetValue<string>().Should().Be("Seed one");
        compared["runs"]![1]!.AsObject().ContainsKey("name").Should().BeFalse();
    }

    [PostgresFact]
    public async Task CompareRuns_PutsRunsSideBySide_InTheOrderAsked()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(runner: runner, storage: storage);
        McpTools.CompleteRuns(factory, runner, storage);
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());
        var first = (await mcp.StructuredAsync("run_simulation", new { code = McpTools.Source, seed = 1 }))["run_id"]!.GetValue<string>();
        var second = (await mcp.StructuredAsync("run_simulation", new { code = McpTools.Source, seed = 2 }))["run_id"]!.GetValue<string>();

        var (result, text) = await mcp.TextAsync("compare_runs", new { run_ids = new[] { second, first } });
        var picked = await mcp.StructuredAsync("compare_runs", new { run_ids = new[] { first, second }, metrics = new[] { "y", "nope" }, points = 3 });

        result["runs"]!.AsArray().Select(r => r!["run_id"]!.GetValue<string>()).Should().Equal(second, first);
        result["runs"]!.AsArray().Select(r => r!["seed"]!.GetValue<long>()).Should().Equal(2, 1);
        result["runs"]![0]!.AsObject().Select(p => p.Key).Should().Equal(RunComparison.RunFields.Except(["changes"]), "nothing changed while it ran");
        result["params"]!.AsObject().Should().BeEmpty();
        result["same_params"]!.ToJsonString().Should().Be("""{"n":10}""");
        result["metrics"]!.AsObject().Select(m => m.Key).Should().Equal("x", "y");
        result["metrics_total"]!.GetValue<int>().Should().Be(2);
        result["metrics"]!["x"]!["last"]!.ToJsonString().Should().Be("[149,149]");
        result["metrics"]!["x"]!["points"]!.AsArray().Select(p => p!.AsArray().Count).Should().Equal(20, 20);
        result["metrics"]!["x"]!["points"]![0]![19]!.ToJsonString().Should().Be("[149,149]");
        text.Should().StartWith("Compared 2 runs.\nEvery run has the same parameter values.\nSame in every run: n=10.");
        text.Should().Contain("| run | status | seed | x (last) | y (last) |");

        picked["metrics"]!.AsObject().Select(m => m.Key).Should().Equal("y");
        picked["metrics"]!["y"]!["points"]![0]!.ToJsonString().Should().Be("[[0,0],[74,740],[148,1480]]");

        (await mcp.ErrorAsync("compare_runs", new { run_ids = new[] { first, first } }))["code"]!.GetValue<string>().Should().Be("invalid-input");
        (await mcp.ErrorAsync("compare_runs", new { run_ids = new[] { first, Guid.NewGuid().ToString() } }))["code"]!.GetValue<string>().Should().Be("not-found");
        (await mcp.ErrorAsync("compare_runs", new { run_ids = new[] { first } }))["code"]!.GetValue<string>().Should().Be("invalid-input");
    }

    [PostgresFact]
    public async Task GetRun_OfASavedBrowserRun_ReportsItsKind()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync(McpTools.Source);
        var detail = await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{simulation}");
        var run = Chaox.Domain.Runs.Run.Uploaded(
            detail.GetProperty("workspaceId").GetGuid(), detail.GetProperty("createdByUserId").GetGuid(), simulation, null,
            new string('a', 64), "{}", 1,
            new Chaox.Domain.Runs.RunUploadReport(Chaox.Domain.Runs.RunStatus.Completed, 150, 150, 0.5, 1, DateTime.UtcNow, 1, null, null, "0.3.0"),
            "s3://chaox/runs/x", null);
        await factory.ExecuteDbContextAsync(async db =>
        {
            db.Runs.Add(run);
            await db.SaveChangesAsync();
        });
        McpTools.PutRecording(storage, run.Id);

        var result = await (await McpRpc.WithKeyAsync(client)).StructuredAsync("get_run", new { run_id = run.Id.ToString() });

        result["kind"]!.GetValue<string>().Should().Be("browser");
        result["metrics"]!["x"]!["points"]!.AsArray().Should().HaveCount(100);
    }

    [PostgresFact]
    public async Task GetRunData_OfARunWithoutARecording_IsNotFound()
    {
        await using var factory = McpEndpointTests.McpFactory();
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());
        var run = (await mcp.StructuredAsync("run_simulation", new { code = McpTools.Source, kind = "batch", wait_seconds = 0 }))["run_id"]!.GetValue<string>();

        var error = await mcp.ErrorAsync("get_run_data", new { run_id = run, what = "metrics" });

        error["code"]!.GetValue<string>().Should().Be("not-found");
        error["message"]!.GetValue<string>().Should().Contain("still queued");
    }

    [PostgresFact]
    public async Task SaveSimulation_BlankSourceCannotCreateAStarterOrLockThePreviousDraft()
    {
        // Without a runner the hosted server saves unchecked, so the tool must reject blank code itself.
        await using var factory = McpEndpointTests.McpFactory(new() { ["CloudRunner:BaseUrl"] = "" });
        var client = factory.CreateClient();
        var mcp = await McpRpc.WithKeyAsync(client);
        var id = await client.CreateSimulationIdAsync("original = 1");

        (await mcp.ErrorAsync("save_simulation", new
        {
            simulation_id = id.ToString(), name = "Walk", code = "   ", new_version = true
        }))["code"]!.GetValue<string>().Should().Be("invalid-input");
        var saved = await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{id}");
        saved.GetProperty("versions").GetArrayLength().Should().Be(1);
        saved.GetProperty("currentSourceCode").GetString().Should().Be("original = 1");
        (await mcp.ErrorAsync("save_simulation", new { name = "Walk", code = "\n" }))["code"]!
            .GetValue<string>().Should().Be("invalid-input");
        (await client.GetItemsAsync($"/api/workspaces/{await client.PersonalSlugAsync()}/simulations"))
            .GetArrayLength().Should().Be(1);
    }

    [PostgresTheory]
    [InlineData("info")]
    [InlineData("readme")]
    [InlineData("visibility")]
    public async Task SaveSimulation_ConcurrentChangesDuringCheckDoNotGetOverwritten(string change)
    {
        var runner = new FakeCloudRunner();
        await using var factory = McpEndpointTests.McpFactory(runner: runner);
        var client = factory.CreateClient();
        var mcp = await McpRpc.WithKeyAsync(client);
        var id = await client.CreateSimulationIdAsync("original = 1");
        var url = $"/api/simulations/{id}";
        (await client.PostAsync($"{url}/versions", null)).EnsureSuccessStatusCode();
        runner.DuringCheck = async _ =>
        {
            object body = change switch
            {
                "info" => new { name = "Someone else's name", description = "A concurrent edit" },
                "readme" => new { readme = "Someone else's notes" },
                _ => new { isPublic = true }
            };
            (await factory.CreateClient().PutAsJsonAsync($"{url}/{change}", body)).EnsureSuccessStatusCode();
        };

        (await mcp.ErrorAsync("save_simulation", new
        {
            simulation_id = id.ToString(), name = "Walk", code = McpTools.Source, readme = "Replace",
            new_version = change != "visibility"
        }))["code"]!.GetValue<string>().Should().Be("invalid-input");
        var saved = await client.GetFromJsonAsync<JsonElement>(url);
        saved.GetProperty("versions").GetArrayLength().Should().Be(2);
        saved.GetProperty("currentSourceCode").GetString().Should().Be("original = 1");
        saved.GetProperty("isPublic").GetBoolean().Should().Be(change == "visibility");
        saved.GetProperty("name").GetString().Should().Be(change == "info" ? "Someone else's name" : "Sim");
        if (change == "readme")
            saved.GetProperty("readme").GetString().Should().Be("Someone else's notes");
    }

    [PostgresFact]
    public async Task SaveSimulation_LeavesOmittedMetadataAloneAfterConcurrentChanges()
    {
        var runner = new FakeCloudRunner();
        await using var factory = McpEndpointTests.McpFactory(runner: runner);
        var client = factory.CreateClient();
        var id = await client.CreateSimulationIdAsync("original = 1");
        var url = $"/api/simulations/{id}";
        runner.DuringCheck = async _ =>
        {
            var other = factory.CreateClient();
            (await other.PutAsJsonAsync($"{url}/info", new { name = "Sim", description = "Keep this" })).EnsureSuccessStatusCode();
            (await other.PutAsJsonAsync($"{url}/readme", new { readme = "Keep that" })).EnsureSuccessStatusCode();
        };

        await (await McpRpc.WithKeyAsync(client)).StructuredAsync("save_simulation", new
        {
            simulation_id = id.ToString(), name = "Rename", code = McpTools.Source
        });
        var saved = await client.GetFromJsonAsync<JsonElement>(url);
        saved.GetProperty("name").GetString().Should().Be("Rename");
        saved.GetProperty("description").GetString().Should().Be("Keep this");
        saved.GetProperty("readme").GetString().Should().Be("Keep that");
        saved.GetProperty("currentSourceCode").GetString().Should().Be(McpTools.Source);
    }

    [PostgresFact]
    public async Task SaveSimulation_VersionLinksDistinguishDraftsFromPublicReleases()
    {
        await using var factory = McpEndpointTests.McpFactory();
        var client = factory.CreateClient();
        var mcp = await McpRpc.WithKeyAsync(client);
        var id = await client.CreateSimulationIdAsync("released = 1", isPublic: true);
        (await client.PostAsync($"/api/simulations/{id}/versions", null)).EnsureSuccessStatusCode();
        var (save, message) = await mcp.TextAsync("save_simulation", new
        {
            simulation_id = id.ToString(), name = "Walk", code = McpTools.Source
        });
        var editor = $"http://localhost:8080/w/{await client.PersonalSlugAsync()}/simulations/{id}";
        save["url"]!.GetValue<string>().Should().Be(editor);
        message.Should().Contain("workspace draft").And.Contain("public");
        var (draft, text) = await mcp.TextAsync("get_simulation", new { simulation_id = id.ToString() });
        draft["url"]!.GetValue<string>().Should().Be(editor);
        text.Should().Contain("workspace draft");

        (await client.PostAsync($"/api/simulations/{id}/versions", null)).EnsureSuccessStatusCode();
        var first = await mcp.StructuredAsync("get_simulation", new { simulation_id = id.ToString(), version = 1 });
        first["url"]!.GetValue<string>().Should().Be($"http://localhost:8080/simulations/{id}?version=1");
        first["code"]!.GetValue<string>().Should().Be("released = 1");
    }

    [PostgresFact]
    public async Task ListAndGetSimulation_ViewersSeeNoEditorLinkAndOutsidersGetTheRelease()
    {
        await using var factory = McpAuthTests.Factory();
        var alice = factory.SignedIn("user|alice", TestClaims.Team("owner"));
        var vera = factory.SignedIn("user|vera", TestClaims.Team("viewer"));
        const string team = "lab";
        var created = await alice.PostAsJsonAsync($"/api/workspaces/{team}/simulations",
            new { name = "Shared model", sourceCode = "released = 1", isPublic = true });
        var id = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        var url = $"/api/simulations/{id}";
        (await alice.PostAsync($"{url}/versions", null)).EnsureSuccessStatusCode();
        (await alice.PutAsJsonAsync($"{url}/current", new { sourceCode = "draft = 2" })).EnsureSuccessStatusCode();
        var viewer = McpAuthTests.Mcp(factory, await Auth.ApiKeyTests.MakeKeyAsync(vera, ["read"], null, team));
        var outside = McpAuthTests.Mcp(factory,
            await Auth.ApiKeyTests.MakeKeyAsync(alice, ["read"], null, await alice.PersonalSlugAsync()));

        var draft = await viewer.StructuredAsync("get_simulation", new { simulation_id = id });
        draft["code"]!.GetValue<string>().Should().Be("draft = 2");
        draft["url"].Should().BeNull("a viewer cannot open the editor and the read-only page shows v1");
        var release = await outside.StructuredAsync("get_simulation", new { simulation_id = id });
        release["code"]!.GetValue<string>().Should().Be("released = 1");
        release["url"]!.GetValue<string>().Should().Be($"https://chaox.example.com/simulations/{id}?version=1");
    }

    [PostgresFact]
    public async Task SaveSimulation_CreatesAPrivateSimulation_UpdatesIt_AndStartsVersions()
    {
        var runner = new FakeCloudRunner();
        await using var factory = McpEndpointTests.McpFactory(runner: runner);
        var client = factory.CreateClient();
        var mcp = await McpRpc.WithKeyAsync(client);

        var created = await mcp.StructuredAsync("save_simulation", new { code = McpTools.Source, name = "Random walk", description = "One walker.", readme = "# Notes" });
        var id = created["simulation_id"]!.GetValue<string>();
        var updated = await mcp.StructuredAsync("save_simulation", new { code = McpTools.Source + "\n# v1b\n", name = "Random walk 2", simulation_id = id });
        var next = await mcp.StructuredAsync("save_simulation", new { code = McpTools.Source + "\n# v2\n", name = "Random walk 2", simulation_id = id, new_version = true });

        created["version"]!.GetValue<int>().Should().Be(1);
        created["url"]!.GetValue<string>().Should().Be($"http://localhost:8080/simulations/{id}");
        created["params_schema"]![0]!["name"]!.GetValue<string>().Should().Be("n", "the server check read the schema");
        updated["version"]!.GetValue<int>().Should().Be(1);
        next["version"]!.GetValue<int>().Should().Be(2);

        var detail = await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{id}");
        detail.GetProperty("isPublic").GetBoolean().Should().BeFalse("agents' simulations are private until a person publishes them");
        detail.GetProperty("name").GetString().Should().Be("Random walk 2");
        detail.GetProperty("description").GetString().Should().Be("One walker.", "a description left out is kept");
        detail.GetProperty("readme").GetString().Should().Be("# Notes");
        detail.GetProperty("currentSourceCode").GetString().Should().EndWith("# v2\n");
        detail.GetProperty("currentParamsSchema")[0].GetProperty("name").GetString().Should().Be("n");
        var versions = detail.GetProperty("versions").EnumerateArray().ToList();
        versions.Should().HaveCount(2);
        versions[0].GetProperty("isLocked").GetBoolean().Should().BeTrue();
        versions[0].GetProperty("isPublished").GetBoolean().Should().BeFalse("CLI new_version keeps the prior version private");
        var v1 = await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{id}/versions/{versions[0].GetProperty("id").GetString()}");
        v1.GetProperty("sourceCode").GetString().Should().EndWith("# v1b\n", "the version locked with its own code");
    }

    [PostgresFact]
    public async Task SaveSimulation_WithNewVersion_PutsTheNotesOnTheVersionItLocks()
    {
        await using var factory = McpEndpointTests.McpFactory(runner: new FakeCloudRunner());
        var client = factory.CreateClient();
        var mcp = await McpRpc.WithKeyAsync(client);
        var id = (await mcp.StructuredAsync("save_simulation", new { code = McpTools.Source, name = "Walk" }))["simulation_id"]!.GetValue<string>();

        var alone = await mcp.ErrorAsync("save_simulation", new { code = McpTools.Source, name = "Walk", simulation_id = id, notes = "Too soon." });
        var creating = await mcp.ErrorAsync("save_simulation", new { code = McpTools.Source, name = "Walk", new_version = true, notes = "Nothing to lock." });
        var tooLong = await mcp.ErrorAsync("save_simulation", new { code = McpTools.Source, name = "Walk", simulation_id = id, new_version = true, notes = new string('n', 2001) });
        await mcp.StructuredAsync("save_simulation", new { code = McpTools.Source + "\n# v2\n", name = "Walk", simulation_id = id, new_version = true, notes = " First cut.\r\nBoids flock. " });
        var (got, text) = await mcp.TextAsync("get_simulation", new { simulation_id = id });

        alone["code"]!.GetValue<string>().Should().Be("invalid-input");
        alone["message"]!.GetValue<string>().Should().Contain("new_version");
        creating["code"]!.GetValue<string>().Should().Be("invalid-input");
        tooLong["code"]!.GetValue<string>().Should().Be("invalid-input", "the input schema's maxLength");
        got["versions"]!.AsArray().Select(v => v!["notes"]?.GetValue<string>()).Should().Equal("First cut.\nBoids flock.", null);
        text.Should().Contain("Version notes (newest first):\n  v1: First cut.\n    Boids flock.\n");
        var detail = await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{id}");
        detail.GetProperty("versions")[0].GetProperty("notes").GetString().Should().Be("First cut.\nBoids flock.");
        detail.GetProperty("versions").GetArrayLength().Should().Be(2, "the refused saves changed nothing");
    }

    [PostgresTheory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task SaveSimulation_RefusesStaleChecksAfterFileEdits(bool startVersion)
    {
        var runner = new FakeCloudRunner();
        await using var factory = McpEndpointTests.McpFactory(runner: runner);
        var client = factory.CreateClient();
        var mcp = await McpRpc.WithKeyAsync(client);
        var id = await client.CreateSimulationIdAsync("original = 1");
        runner.DuringCheck = async _ =>
        {
            (await DataFilesApiTests.PutAsync(factory.CreateClient(), id, "k.csv", "k"u8.ToArray())).EnsureSuccessStatusCode();
        };
        var error = await mcp.ErrorAsync("save_simulation", new
        {
            code = McpTools.Source, name = "Walk", simulation_id = id.ToString("D"), new_version = startVersion
        });
        error["code"]!.GetValue<string>().Should().Be("invalid-input");
        error["message"]!.GetValue<string>().Should().Contain("draft changed");
        var current = await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{id}");
        current.GetProperty("currentSourceCode").GetString().Should().Be("original = 1");
        current.GetProperty("versions").GetArrayLength().Should().Be(1);
    }

    [PostgresFact]
    public async Task SaveSimulation_RefusesCodeThatDoesntLoad()
    {
        var runner = new FakeCloudRunner { CheckResponse = _ => FakeCloudRunner.Failed("SyntaxError: invalid syntax", 3) };
        await using var factory = McpEndpointTests.McpFactory(runner: runner);
        var client = factory.CreateClient();
        var mcp = await McpRpc.WithKeyAsync(client);

        var error = await mcp.ErrorAsync("save_simulation", new { code = "def setup(sim)\n", name = "Broken" });

        error["code"]!.GetValue<string>().Should().Be("invalid-input");
        error["message"]!.GetValue<string>().Should().Be("The code has errors: line 3: SyntaxError: invalid syntax.");
        (await client.GetItemsAsync($"/api/workspaces/{await client.PersonalSlugAsync()}/simulations"))
            .GetArrayLength().Should().Be(0);
    }

    [PostgresFact]
    public async Task ListAndGetSimulation_ReadTheWorkspaceAndTheGallery()
    {
        await using var factory = McpEndpointTests.McpFactory();
        var client = factory.CreateClient();
        var mcp = await McpRpc.WithKeyAsync(client);
        var walk = (await mcp.StructuredAsync("save_simulation", new { code = McpTools.Source, name = "Random walk", description = "Brownian motion" }))["simulation_id"]!.GetValue<string>();
        await mcp.StructuredAsync("save_simulation", new { code = McpTools.Source, name = "Forest fire" });
        var gallery = await client.CreateSimulationIdAsync(McpTools.Source, isPublic: true);
        (await client.PostAsync($"/api/simulations/{gallery}/versions", null)).EnsureSuccessStatusCode();

        var all = (await mcp.StructuredAsync("list_simulations"))["simulations"]!.AsArray();
        var brownian = (await mcp.StructuredAsync("list_simulations", new { query = "BROWNIAN motion" }))["simulations"]!.AsArray();
        var published = (await mcp.StructuredAsync("list_simulations", new { scope = "public" }))["simulations"]!.AsArray();
        var one = (await mcp.StructuredAsync("list_simulations", new { limit = 1 }))["simulations"]!.AsArray();
        var (detail, detailText) = await mcp.TextAsync("get_simulation", new { simulation_id = gallery.ToString() });
        var first = await mcp.StructuredAsync("get_simulation", new { simulation_id = gallery.ToString(), version = 1 });

        all.Should().HaveCount(3);
        all[0]!["name"]!.GetValue<string>().Should().Be("Sim", "most recently updated first");
        brownian.Should().ContainSingle().Which!["id"]!.GetValue<string>().Should().Be(walk);
        brownian[0]!["workspace"]!.GetValue<string>().Should().Be(await client.PersonalSlugAsync());
        brownian[0]!["public"]!.GetValue<bool>().Should().BeFalse();
        published.Should().ContainSingle().Which!["id"]!.GetValue<string>().Should().Be(gallery.ToString());
        one.Should().HaveCount(1);
        detail["version"]!.GetValue<int>().Should().Be(2);
        detail["versions"]!.AsArray().Select(v => v!["locked"]!.GetValue<bool>()).Should().Equal(true, false);
        detail["versions"]!.AsArray().Select(v => v!["published"]!.GetValue<bool>()).Should().Equal(true, false);
        detail["code"]!.GetValue<string>().Should().Be(McpTools.Source);
        detail["public"]!.GetValue<bool>().Should().BeTrue();
        detailText.Should().StartWith($"Simulation {gallery:D} \"Sim\", version 2 of 2 (workspace draft");
        detailText.Should().Contain("Data files: none.").And.EndWith("```python\n" + McpTools.Source.TrimEnd('\n') + "\n```");
        first["version"]!.GetValue<int>().Should().Be(1);
        (await mcp.ErrorAsync("get_simulation", new { simulation_id = Guid.NewGuid().ToString() }))["code"]!.GetValue<string>().Should().Be("not-found");
        (await mcp.ErrorAsync("get_simulation", new { simulation_id = gallery.ToString(), version = 9 }))["code"]!.GetValue<string>().Should().Be("not-found");
        (await mcp.ErrorAsync("list_simulations", new { workspace = "someone-else" }))["code"]!.GetValue<string>().Should().Be("forbidden");
    }

    /// <summary>
    /// <c>list_simulations</c>' <c>packages</c> and <c>has_data_files</c> in the workspace and the gallery: they read the
    /// version lists show (the latest published one, else the editable one), and each entry has its thumbnail's absolute
    /// URL.
    /// </summary>
    [PostgresFact]
    public async Task ListSimulations_FiltersByPackagesAndDataFiles_AsTheGalleryDoes_WithThumbnails()
    {
        await using var factory = McpEndpointTests.McpFactory(new() { ["App:PublicUrl"] = "https://chaox.example.com" }, storage: new InMemoryObjectStorage());
        var client = McpEndpointTests.Client(factory, "https://chaox.example.com");
        var mcp = await McpRpc.WithKeyAsync(client);
        var flock = await Gallery.GalleryApiTests.PublishedAsync(client, "import numpy as np\nimport networkx as nx\n");
        var queue = await Gallery.GalleryApiTests.PublishedAsync(client, "import simpy\nimport numpy as np\n", dataFile: "arrivals.csv");
        var changed = await Gallery.GalleryApiTests.PublishedAsync(client, "from scipy import integrate\n");
        // The editable version imports numpy now, but lists show (and filter by) the published one.
        (await client.PutAsJsonAsync($"/api/simulations/{changed}/current", new { sourceCode = "import numpy as np\n" })).EnsureSuccessStatusCode();
        var draft = await client.CreateSimulationIdAsync("import numpy as np\n");
        var png = TestPng.Create(16, 10);
        (await Gallery.GalleryApiTests.PutThumbnailAsync(client, flock, png)).EnsureSuccessStatusCode();

        async Task<Guid[]> ListAsync(object arguments) =>
            (await mcp.StructuredAsync("list_simulations", arguments))["simulations"]!.AsArray()
            .Select(s => Guid.Parse(s!["id"]!.GetValue<string>())).ToArray();

        (await ListAsync(new { })).Should().BeEquivalentTo([flock, queue, changed, draft]);
        (await ListAsync(new { packages = new[] { "numpy" } })).Should().BeEquivalentTo([flock, queue, draft], "changed's published version doesn't import numpy");
        (await ListAsync(new { packages = new[] { "scipy" } })).Should().Equal(changed);
        (await ListAsync(new { packages = new[] { "numpy", "networkx", "numpy" } })).Should().Equal(flock);
        (await ListAsync(new { has_data_files = true })).Should().Equal(queue);
        (await ListAsync(new { has_data_files = false, packages = new[] { "numpy" } })).Should().BeEquivalentTo([flock, draft]);
        (await ListAsync(new { scope = "public", packages = new[] { "numpy" } })).Should().BeEquivalentTo([flock, queue], "the draft isn't published");
        (await ListAsync(new { scope = "public", has_data_files = false })).Should().BeEquivalentTo([flock, changed]);
        (await ListAsync(new { scope = "public", packages = new[] { "pandas" } })).Should().BeEmpty();

        var entries = (await mcp.StructuredAsync("list_simulations"))["simulations"]!.AsArray().ToDictionary(s => Guid.Parse(s!["id"]!.GetValue<string>()));
        var url = entries[flock]!["thumbnail_url"]!.GetValue<string>();
        url.Should().Be($"https://chaox.example.com/api/simulations/{flock}/thumbnail?v={Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(png))[..16]}");
        entries[queue]!["thumbnail_url"].Should().BeNull();
        var gallery = (await mcp.StructuredAsync("list_simulations", new { scope = "public", packages = new[] { "networkx" } }))["simulations"]!.AsArray();
        gallery.Single()!["thumbnail_url"]!.GetValue<string>().Should().Be(url);
        var served = await client.GetAsync(new Uri(url).PathAndQuery);
        served.StatusCode.Should().Be(HttpStatusCode.OK);
        (await served.Content.ReadAsByteArrayAsync()).Should().Equal(png);
        (await mcp.ErrorAsync("list_simulations", new { packages = new[] { "tensorflow" } }))["code"]!.GetValue<string>().Should().Be("invalid-input");
        (await mcp.ErrorAsync("list_simulations", new { packages = Array.Empty<string>() }))["code"]!.GetValue<string>().Should().Be("invalid-input");
    }

    [PostgresFact]
    public async Task EntitlementProblems_AreToolErrors_WithTheAccountLinks()
    {
        await using var factory = McpEndpointTests.McpFactory();
        factory.Plan = TestClaims.Limited("concurrent_cloud_runs", 0);
        await using var noCloud = McpEndpointTests.McpFactory();
        noCloud.Plan = TestClaims.Plan(["ai"]);

        var limit = await (await McpRpc.WithKeyAsync(factory.CreateClient())).ErrorAsync("run_simulation", new { code = McpTools.Source });
        var feature = await (await McpRpc.WithKeyAsync(noCloud.CreateClient())).ErrorAsync("run_simulation", new { code = McpTools.Source });

        limit["code"]!.GetValue<string>().Should().Be("limit-reached");
        limit["links"]!["upgrade"]!.GetValue<string>().Should().StartWith("https://account.example.com/billing?product=chaox");
        limit["detail"]!["limit"]!.GetValue<string>().Should().Be("concurrent_cloud_runs");
        feature["code"]!.GetValue<string>().Should().Be("feature-not-included");
    }
}
