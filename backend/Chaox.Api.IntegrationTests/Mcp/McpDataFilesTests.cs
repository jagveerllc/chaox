using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.IntegrationTests.DataFiles;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Runs.Services;
using FluentAssertions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Mcp;

/// <summary>
/// The data file tools (C16) through <c>/mcp</c>: put, get and delete, the files with previews in
/// <c>get_simulation</c>, checks with a simulation's files, the save check and missing files, and the errors. Every
/// result is checked against its tool's <c>outputSchema</c>.
/// </summary>
public class McpDataFilesTests
{
    private const string Table = "x,y\n1,2\n3,4\n";
    private static readonly string Lines = string.Concat(Enumerable.Range(1, 30).Select(i => $"line {i}\n"));
    private static readonly byte[] Blob = [0, 1, 2, 255, 254, 0];

    [PostgresFact]
    public async Task Files_ArePut_Listed_Read_AndDeleted()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(storage: storage);
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());
        var sid = await SaveAsync(mcp);

        var put = await mcp.StructuredAsync("put_data_file", new { simulation_id = sid, name = "table.csv", text = Table });
        put["simulation_id"]!.GetValue<string>().Should().Be(sid);
        put["version"]!.GetValue<int>().Should().Be(1);
        put["file"]!["sha256"]!.GetValue<string>().Should().Be(DataFilesApiTests.Sha(Encoding.UTF8.GetBytes(Table)));
        put["file"]!["size"]!.GetValue<long>().Should().Be(Table.Length);
        await mcp.StructuredAsync("put_data_file", new { simulation_id = sid, name = "blob.bin", base64 = Convert.ToBase64String(Blob) });
        await mcp.StructuredAsync("put_data_file", new { simulation_id = sid, name = "lines.txt", text = Lines });
        var again = await mcp.StructuredAsync("put_data_file", new { simulation_id = sid, name = "table.csv", text = Table });
        Names(again["data_files"]!).Should().Equal("blob.bin", "lines.txt", "table.csv");
        storage.Objects.Should().HaveCount(3);

        var (simulation, simulationText) = await mcp.TextAsync("get_simulation", new { simulation_id = sid });
        simulationText.Should().Contain("Data files (3; the code reads them with cx.data(name)):\n  blob.bin (")
            .And.Contain($"\n  table.csv ({Table.Length} bytes)\n    x,y\n");
        var files = simulation["data_files"]!.AsArray().ToDictionary(f => f!["name"]!.GetValue<string>(), f => f!.AsObject());
        files["table.csv"]["preview"]!.GetValue<string>().Should().Be(Table);
        files["lines.txt"]["preview"]!.GetValue<string>().Should().Be(string.Concat(Enumerable.Range(1, 20).Select(i => $"line {i}\n")));
        files["blob.bin"].ContainsKey("preview").Should().BeFalse("a binary file has no preview");
        files["blob.bin"]["uploaded_at"]!.GetValue<string>().Should().EndWith("Z");

        var (head, headText) = await mcp.TextAsync("get_data_file", new { simulation_id = sid, name = "table.csv" });
        headText.Should().Be($"table.csv: {Table.Length} bytes:\n{Table}", "the text read comes in the text content too");
        head["text"]!.GetValue<string>().Should().Be(Table);
        head["truncated"]!.GetValue<bool>().Should().BeFalse();
        var cut = await mcp.StructuredAsync("get_data_file", new { simulation_id = sid, name = "table.csv", max_bytes = 4 });
        cut["text"]!.GetValue<string>().Should().Be("x,y\n");
        cut["truncated"]!.GetValue<bool>().Should().BeTrue();
        var (binary, binaryText) = await mcp.TextAsync("get_data_file", new { simulation_id = sid, name = "blob.bin" });
        binaryText.Should().NotContain("/api/", "a signed link never goes in the text");
        binary.ContainsKey("text").Should().BeFalse();
        binary["size"]!.GetValue<long>().Should().Be(Blob.Length);

        // The download link works without credentials, and only for that file.
        var link = new Uri(binary["download_url"]!.GetValue<string>());
        (await factory.CreateClient().GetByteArrayAsync(link.PathAndQuery)).Should().Equal(Blob);

        var left = await mcp.StructuredAsync("delete_data_file", new { simulation_id = sid, name = "blob.bin" });
        Names(left["data_files"]!).Should().Equal("lines.txt", "table.csv");
        (await mcp.ErrorAsync("delete_data_file", new { simulation_id = sid, name = "blob.bin" }))["code"]!.GetValue<string>().Should().Be("not-found");
        storage.Objects.Should().HaveCount(2);
    }

    [PostgresFact]
    public async Task ANewVersion_StartsWithTheFiles_AndTheLockedOneKeepsItsOwn()
    {
        await using var factory = McpEndpointTests.McpFactory();
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());
        var sid = await SaveAsync(mcp);
        await mcp.StructuredAsync("put_data_file", new { simulation_id = sid, name = "table.csv", text = Table });

        var v2 = await mcp.StructuredAsync("save_simulation", new { code = McpTools.Source + "\n# v2\n", name = "Data", simulation_id = sid, new_version = true });
        v2["version"]!.GetValue<int>().Should().Be(2);
        (await mcp.StructuredAsync("put_data_file", new { simulation_id = sid, name = "v2.txt", text = "only in v2\n" }))["version"]!.GetValue<int>().Should().Be(2);

        Names((await mcp.StructuredAsync("get_simulation", new { simulation_id = sid }))["data_files"]!).Should().Equal("table.csv", "v2.txt");
        Names((await mcp.StructuredAsync("get_simulation", new { simulation_id = sid, version = 1 }))["data_files"]!).Should().Equal("table.csv");
        (await mcp.ErrorAsync("get_data_file", new { simulation_id = sid, name = "v2.txt", version = 1 }))["code"]!.GetValue<string>().Should().Be("not-found");
        (await mcp.StructuredAsync("get_data_file", new { simulation_id = sid, name = "table.csv", version = 1 }))["text"]!.GetValue<string>().Should().Be(Table);
    }

    [PostgresFact]
    public async Task BadArguments_AreInvalidInput_AndNothingIsStored()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(storage: storage);
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());
        var sid = await SaveAsync(mcp);

        foreach (var arguments in new object[]
                 {
                     new { simulation_id = sid, name = "a.csv", text = "a\n", base64 = "YQo=" },
                     new { simulation_id = sid, name = "a.csv" },
                     new { simulation_id = sid, name = "a.csv", base64 = "not base64!" },
                     new { simulation_id = sid, name = "a.csv", base64 = "YQo" },
                     new { simulation_id = sid, name = "a.csv", base64 = "YQ\no=" },
                     new { simulation_id = sid, name = "a.csv", base64 = "YQ-_" },
                     new { simulation_id = sid, name = "a.csv", base64 = "Y=Qo" },
                     new { simulation_id = sid, name = "../a.csv", text = "a\n" },
                     new { simulation_id = sid, name = "data/a.csv", text = "a\n" },
                     new { simulation_id = sid, name = ".a", text = "a\n" },
                     new { simulation_id = sid, name = "a.", text = "a\n" },
                     new { simulation_id = sid, name = "a b.csv", text = "a\n" },
                     new { simulation_id = sid, name = "a.csv\n", text = "a\n" }
                 })
        {
            var error = await mcp.ErrorAsync("put_data_file", arguments);
            error["code"]!.GetValue<string>().Should().Be("invalid-input", JsonSerializer.Serialize(arguments));
        }
        (await mcp.ErrorAsync("get_data_file", new { simulation_id = sid, name = "a.csv\n" }))["code"]!.GetValue<string>().Should().Be("invalid-input");
        (await mcp.ErrorAsync("put_data_file", new { simulation_id = "no-such-simulation-0000", name = "a.csv", text = "a\n" }))["code"]!
            .GetValue<string>().Should().Be("not-found");
        (await mcp.ErrorAsync("get_data_file", new { simulation_id = sid, name = "nothing.csv" }))["code"]!.GetValue<string>().Should().Be("not-found");
        (await mcp.ErrorAsync("check_simulation", new { code = McpTools.Source, version = 1 }))["code"]!.GetValue<string>().Should().Be("invalid-input");
        (await mcp.StructuredAsync("get_simulation", new { simulation_id = sid }))["data_files"]!.AsArray().Should().BeEmpty();
        storage.Objects.Should().BeEmpty();
    }

    [PostgresFact]
    public async Task MoreThan5MiB_IsTooLarge_AsAToolError()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(storage: storage);
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());
        var sid = await SaveAsync(mcp);

        var big = Convert.ToBase64String(new byte[5 * 1024 * 1024 + 1]);
        (await mcp.ErrorAsync("put_data_file", new { simulation_id = sid, name = "big.bin", base64 = big }))["code"]!.GetValue<string>().Should().Be("too-large");
        // Under 5 MiB characters, over 5 MiB of UTF-8, sent as UTF-8 (the test client would escape every é to six bytes).
        var wide = new string('é', 2_700_000);
        var message = "{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"tools/call\",\"params\":{\"name\":\"put_data_file\",\"arguments\":" +
                      "{\"simulation_id\":\"" + sid + "\",\"name\":\"wide.txt\",\"text\":\"" + wide + "\"}}}";
        using (var response = await mcp.PostAsync(message))
        {
            response.StatusCode.Should().Be(HttpStatusCode.OK);
            var body = await response.Content.ReadAsStringAsync();
            body.Should().Contain("\"isError\":true").And.Contain("\"code\":\"too-large\"");
        }
        // Exactly 5 MiB fits.
        var limit = Convert.ToBase64String(new byte[5 * 1024 * 1024]);
        (await mcp.StructuredAsync("put_data_file", new { simulation_id = sid, name = "limit.bin", base64 = limit }))["file"]!["size"]!.GetValue<long>()
            .Should().Be(5 * 1024 * 1024);
        storage.Objects.Should().HaveCount(1);
    }

    [PostgresFact]
    public async Task TheVersionsLimits_AreLimitReached_WithTheLimitInDetail()
    {
        await using var factory = McpEndpointTests.McpFactory(new() { ["Data:MaxFiles"] = "1" });
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());
        var sid = await SaveAsync(mcp);
        await mcp.StructuredAsync("put_data_file", new { simulation_id = sid, name = "a.csv", text = "a\n" });

        var error = await mcp.ErrorAsync("put_data_file", new { simulation_id = sid, name = "b.csv", text = "b\n" });
        error["code"]!.GetValue<string>().Should().Be("limit-reached");
        error["detail"]!["limit"]!.GetValue<string>().Should().Be("max_data_files");
        error["detail"]!["max"]!.GetValue<long>().Should().Be(1);
    }

    [PostgresFact]
    public async Task ChecksAndRuns_OfASimulation_GetItsFiles()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(runner: runner, storage: storage);
        McpTools.CompleteRuns(factory, runner, storage);
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());
        var sid = await SaveAsync(mcp);
        await mcp.StructuredAsync("put_data_file", new { simulation_id = sid, name = "table.csv", text = Table });

        await mcp.StructuredAsync("check_simulation", new { code = McpTools.Source, simulation_id = sid });
        runner.Checks.Last().Data!.Select(f => f.Name).Should().Equal("table.csv");
        await mcp.StructuredAsync("check_simulation", new { code = McpTools.Source, simulation_id = sid, version = 1 });
        runner.Checks.Last().Data!.Should().ContainSingle();
        (await mcp.ErrorAsync("check_simulation", new { code = McpTools.Source, simulation_id = sid, version = 5 }))["code"]!.GetValue<string>().Should().Be("not-found");
        await mcp.StructuredAsync("check_simulation", new { code = McpTools.Source });
        runner.Checks.Last().Data.Should().BeNull("code alone has no files");

        var run = await mcp.StructuredAsync("run_simulation", new { simulation_id = sid });
        runner.Submitted[Guid.Parse(run["run_id"]!.GetValue<string>())].Data!.Select(f => f.Name).Should().Equal("table.csv");
        var scratch = await mcp.StructuredAsync("run_simulation", new { code = McpTools.Source });
        runner.Submitted[Guid.Parse(scratch["run_id"]!.GetValue<string>())].Data.Should().BeNull();
    }

    [PostgresFact]
    public async Task ARunThatLacksADataFile_SaysHowToGiveItOne()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(runner: runner, storage: storage);
        runner.AfterRunCreated = id =>
        {
            _ = Task.Run(async () =>
            {
                await Task.Delay(50);
                await Callbacks.PostAsync(factory.CreateClient(), id, new
                {
                    runId = id, status = "failed", stepsCompleted = 0, durationSeconds = 1.0, cpuMillicores = 1000,
                    error = new
                    {
                        phase = "setup", line = 5, data_file = "cities.csv",
                        message = "FileNotFoundError: no data file named 'cities.csv'; this simulation has no data files"
                    }
                });
            });
            return Task.CompletedTask;
        };
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());

        // Code alone runs without data files (A2): the error says to save it, put the file and run it by id.
        var (scratch, text) = await mcp.TextAsync("run_simulation", new { code = McpTools.Source });
        scratch["status"]!.GetValue<string>().Should().Be("failed");
        var message = scratch["error"]!["message"]!.GetValue<string>();
        message.Should().Be("FileNotFoundError: no data file named 'cities.csv'; this simulation has no data files. Code alone runs " +
                            "without data files: save it with save_simulation, put_data_file 'cities.csv' (and any other file it reads), " +
                            "then run it with simulation_id.");
        scratch["error"]!["data_file"]!.GetValue<string>().Should().Be("cities.csv");
        text.Should().Contain(message);
        (await mcp.StructuredAsync("get_run", new { run_id = scratch["run_id"]!.GetValue<string>() }))["error"]!["message"]!.GetValue<string>()
            .Should().Be(message, "get_run says it once too");

        var sid = await SaveAsync(mcp);
        var saved = await mcp.StructuredAsync("run_simulation", new { simulation_id = sid });
        saved["error"]!["message"]!.GetValue<string>().Should().EndWith($"no data files. Add it to simulation {sid} with put_data_file, then run it again.");
    }

    [PostgresFact]
    public async Task TheSaveCheck_PassesAnErrorOnlyAMissingDataFileCaused()
    {
        var runner = new FakeCloudRunner();
        await using var factory = McpEndpointTests.McpFactory(runner: runner);
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());
        runner.CheckResponse = request => Problems(request.Data is { Count: > 0 }
            ? "[]"
            : """
              [{"severity": "warning", "phase": "load", "line": 4, "message": "sim.py reads data file 'table.csv', which this simulation doesn't have", "data_file": "table.csv"},
               {"severity": "error", "phase": "load", "line": 4, "message": "FileNotFoundError: no data file 'table.csv'", "data_file": "table.csv"}]
              """);

        // A new simulation has no files yet: the error is the missing file's, so it is saved.
        var saved = await mcp.StructuredAsync("save_simulation", new { code = McpTools.Source, name = "Reads at the top" });
        var sid = saved["simulation_id"]!.GetValue<string>();
        await mcp.StructuredAsync("put_data_file", new { simulation_id = sid, name = "table.csv", text = Table });

        // Saving it again checks it with its files.
        await mcp.StructuredAsync("save_simulation", new { code = McpTools.Source + "\n# 2\n", name = "Reads at the top", simulation_id = sid });
        runner.Checks.Last().Data!.Select(f => f.Name).Should().Equal("table.csv");

        // Any other load error still refuses the save.
        runner.CheckResponse = _ => Problems("""
            [{"severity": "error", "phase": "load", "line": 4, "message": "FileNotFoundError: no data file 'table.csv'", "data_file": "table.csv"},
             {"severity": "error", "phase": "load", "line": 9, "message": "NameError: name 'np' is not defined"}]
            """);
        (await mcp.ErrorAsync("save_simulation", new { code = McpTools.Source, name = "Broken" }))["code"]!.GetValue<string>().Should().Be("invalid-input");
        runner.CheckResponse = _ => Problems("""[{"severity": "error", "phase": "params", "message": "n: min > max"}]""");
        (await mcp.ErrorAsync("save_simulation", new { code = McpTools.Source, name = "Broken" }))["code"]!.GetValue<string>().Should().Be("invalid-input");
    }

    [PostgresFact]
    public async Task OthersPrivateFiles_AreNotFound_AndPublicOnesReadable()
    {
        await using var factory = ApiKeyTests.OidcFactory();
        var alice = factory.SignedIn("user|alice");
        var bob = factory.SignedIn("user|bob");
        var closed = await alice.CreateSimulationIdAsync(isPublic: false);
        var open = await alice.CreateSimulationIdAsync(isPublic: true);
        foreach (var simulation in new[] { closed, open })
            (await DataFilesApiTests.PutAsync(alice, simulation, "a.csv", Encoding.UTF8.GetBytes(Table))).EnsureSuccessStatusCode();
        var token = await ApiKeyTests.MakeKeyAsync(bob, "read", "run", "write");
        var mcp = new McpRpc(ApiKeyTests.KeyClient(factory, token));

        (await mcp.ErrorAsync("get_data_file", new { simulation_id = open.ToString(), name = "a.csv" }))["code"]!
            .GetValue<string>().Should().Be("not-found", "the model has no publication");
        (await alice.PostAsync($"/api/simulations/{open}/versions", null)).EnsureSuccessStatusCode();
        (await DataFilesApiTests.PutAsync(alice, open, "a.csv", Encoding.UTF8.GetBytes("private replacement"))).EnsureSuccessStatusCode();
        (await mcp.ErrorAsync("get_data_file", new { simulation_id = open.ToString(), version = 2, name = "a.csv" }))["code"]!
            .GetValue<string>().Should().Be("not-found");
        (await mcp.ErrorAsync("get_simulation", new { simulation_id = open.ToString(), version = 2 }))["code"]!
            .GetValue<string>().Should().Be("not-found");
        var (detail, body) = await mcp.TextAsync("get_simulation", new { simulation_id = open.ToString() });
        detail["versions"]!.AsArray().Should().ContainSingle();
        detail["version"]!.GetValue<int>().Should().Be(1);
        body.Should().NotContain("private replacement");
        (await mcp.ErrorAsync("get_data_file", new { simulation_id = closed.ToString(), name = "a.csv" }))["code"]!.GetValue<string>().Should().Be("not-found");
        (await mcp.StructuredAsync("get_data_file", new { simulation_id = open.ToString(), name = "a.csv" }))["text"]!.GetValue<string>().Should().Be(Table);
        (await mcp.ErrorAsync("put_data_file", new { simulation_id = open.ToString(), name = "b.csv", text = "b" }))["code"]!.GetValue<string>()
            .Should().Be("forbidden", "a public simulation is read-only to others");
        (await mcp.ErrorAsync("delete_data_file", new { simulation_id = open.ToString(), name = "a.csv" }))["code"]!.GetValue<string>().Should().Be("forbidden");
        (await mcp.StructuredAsync("get_simulation", new { simulation_id = open.ToString() }))["data_files"]![0]!["preview"]!.GetValue<string>().Should().Be(Table);
    }

    private static async Task<string> SaveAsync(McpRpc mcp) =>
        (await mcp.StructuredAsync("save_simulation", new { code = McpTools.Source, name = "Data" }))["simulation_id"]!.GetValue<string>();

    private static IEnumerable<string> Names(JsonNode files) => files.AsArray().Select(f => f!["name"]!.GetValue<string>());

    private static CheckResult Problems(string problems)
    {
        using var document = JsonDocument.Parse(
            "{\"ok\":" + (problems.Trim() == "[]" ? "true" : "false") + ",\"problems\":" + problems +
            ",\"params\":[{\"name\":\"n\",\"kind\":\"integer\",\"default\":10,\"min\":1,\"max\":100}],\"settings\":{\"steps\":10,\"dt\":1.0}," +
            "\"channels\":{\"order\":[],\"items\":{}}}");
        return new CheckResult(document.RootElement);
    }
}
