using System.IO.Compression;
using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Api.IntegrationTests.TestSupport;
using FluentAssertions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Runs;

/// <summary>
/// <c>POST /api/simulations/{id}/runs/upload</c>: saving a browser run's C4 recording. What is checked, the caps, and
/// that nothing is left behind when it is refused.
/// </summary>
public class RunUploadApiTests
{
    public const string Source = "import chaox as cx\n\ndef setup(sim):\n    pass\n\ndef step(sim, dt):\n    cx.metric(\"x\", 1)\n";

    [PostgresFact]
    public async Task AValidRecording_IsStored_AndRecordedAsABrowserRun()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync(source: Source);

        var response = await client.PostAsync($"/api/simulations/{simulation}/runs/upload",
            Recording(manifest: m => m["changes"] = JsonNode.Parse("""[{"step":2,"params":{"n":6}}]""")));

        response.StatusCode.Should().Be(HttpStatusCode.Created);
        var run = await response.Content.ReadFromJsonAsync<JsonElement>();
        var id = run.GetProperty("id").GetGuid();
        response.Headers.Location!.ToString().Should().Be($"/api/runs/{id}");
        run.GetProperty("kind").GetString().Should().Be("browser");
        run.GetProperty("status").GetString().Should().Be("completed");
        run.GetProperty("seed").GetInt64().Should().Be(42);
        run.GetProperty("params").GetProperty("n").GetInt32().Should().Be(5);
        run.GetProperty("changes").GetRawText().Should().Be("""[{"step":2,"params":{"n":6}}]""");
        run.GetProperty("steps").GetInt32().Should().Be(3);
        run.GetProperty("stepsCompleted").GetInt32().Should().Be(3);
        run.GetProperty("runtimeVersion").GetString().Should().Be("0.3.0");
        run.GetProperty("summary").GetProperty("x").GetInt32().Should().Be(1);
        run.GetProperty("resources").ValueKind.Should().Be(JsonValueKind.Null);
        run.GetProperty("hasRecording").GetBoolean().Should().BeTrue();
        run.GetProperty("simulationVersionId").ValueKind.Should().Be(JsonValueKind.String, "it ran the saved code");
        run.GetProperty("codeSha256").GetString().Should().Be(Sha(Source));

        storage.Objects.Keys.Should().BeEquivalentTo(
            new[] { "run.json", "sim.py", "metrics.csv", "logs.jsonl", "frames/000000.cxf.gz" }.Select(p => $"s3://chaox/runs/{id}/{p}"));
        storage.Objects[$"s3://chaox/runs/{id}/frames/000000.cxf.gz"].ContentType.Should().Be("application/gzip");
        (await client.GetStringAsync($"/api/runs/{id}/files/sim.py")).Should().Be(Source);
        factory.Meter.Reserved.Should().BeEmpty("browser runs aren't metered");
        (await client.GetItemsAsync($"/api/simulations/{simulation}/runs")).GetArrayLength().Should().Be(1);
    }

    [PostgresTheory]
    [InlineData("missing run.json", "needs run.json and sim.py")]
    [InlineData("missing sim.py", "needs run.json and sim.py")]
    [InlineData("other file", "not a recording file")]
    [InlineData("traversal", "not a recording file")]
    [InlineData("unlisted chunk", "doesn't list it")]
    [InlineData("missing chunk", "wasn't sent")]
    [InlineData("chunk not gzip", "not gzip")]
    [InlineData("wrong sha", "code_sha256")]
    [InlineData("wrong format", "chaox-run/1")]
    [InlineData("not json", "valid JSON")]
    [InlineData("still running", "status")]
    [InlineData("bad seed", "seed")]
    [InlineData("bad params", "params")]
    [InlineData("bad changes", "step and params")]
    [InlineData("value field", "file part")]
    [InlineData("not utf8", "UTF-8")]
    public async Task AnInvalidRecording_IsRefused_AndNothingIsStored(string what, string reason)
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync(source: Source);
        var content = what switch
        {
            "missing run.json" => Recording(omit: "run.json"),
            "missing sim.py" => Recording(omit: "sim.py"),
            "other file" => Recording(extra: ("index.html", "<script>alert(1)</script>"u8.ToArray())),
            "traversal" => Recording(extra: ("frames/../../x/run.json", "{}"u8.ToArray())),
            "unlisted chunk" => Recording(extra: ("frames/000001.cxf.gz", Gzip("x"))),
            "missing chunk" => Recording(omit: "frames/000000.cxf.gz"),
            "chunk not gzip" => Recording(chunk: "plain"u8.ToArray()),
            "wrong sha" => Recording(manifest: m => m["code_sha256"] = new string('0', 64)),
            "wrong format" => Recording(manifest: m => m["format"] = "chaox-run/0"),
            "not json" => Recording(rawManifest: "{not json"),
            "still running" => Recording(manifest: m => m["status"] = "running"),
            "bad seed" => Recording(manifest: m => m["seed"] = -3),
            "bad params" => Recording(manifest: m => m["params"] = new JsonArray(1, 2)),
            "bad changes" => Recording(manifest: m => m["changes"] = new JsonArray(1, 2)),
            "value field" => WithValue(Recording()),
            "not utf8" => Recording(source: [0xff, 0xfe, 0x00]),
            _ => throw new ArgumentOutOfRangeException(nameof(what))
        };

        var response = await client.PostAsync($"/api/simulations/{simulation}/runs/upload", content);

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest, what);
        var problem = await response.Content.ReadFromJsonAsync<JsonElement>();
        problem.GetProperty("type").GetString().Should().Be("invalid-recording");
        problem.GetProperty("detail").GetString().Should().Contain(reason);
        storage.Objects.Should().BeEmpty();
        (await client.GetItemsAsync($"/api/simulations/{simulation}/runs")).GetArrayLength().Should().Be(0);
    }

    [PostgresFact]
    public async Task ARecordingOverTheCap_Is413()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), new() { ["Runs:Upload:MaxMegabytes"] = "1" }, storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync(source: Source);
        var big = new byte[1024 * 1024 + 1];
        big[0] = 0x1f;
        big[1] = 0x8b;

        var response = await client.PostAsync($"/api/simulations/{simulation}/runs/upload", Recording(chunk: big));

        response.StatusCode.Should().Be(HttpStatusCode.RequestEntityTooLarge);
        var problem = await response.Content.ReadFromJsonAsync<JsonElement>();
        problem.GetProperty("type").GetString().Should().Be("recording-too-large");
        problem.GetProperty("maxBytes").GetInt64().Should().Be(1024 * 1024);
        storage.Objects.Should().BeEmpty();
    }

    [PostgresFact]
    public async Task OtherCode_IsSaved_ButNotTiedToTheVersion()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync(source: "def setup(sim): pass\ndef step(sim, dt): pass\n");

        var run = await (await client.PostAsync($"/api/simulations/{simulation}/runs/upload", Recording())).Content.ReadFromJsonAsync<JsonElement>();

        run.GetProperty("simulationVersionId").ValueKind.Should().Be(JsonValueKind.Null);
    }

    [PostgresFact]
    public async Task RetentionApplies_ToUploadedRunsToo()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        factory.Plan = TestClaims.Limited("run_retention_days", 7);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync(source: Source);

        var run = await (await client.PostAsync($"/api/simulations/{simulation}/runs/upload", Recording())).Content.ReadFromJsonAsync<JsonElement>();

        run.GetProperty("expiresAtUtc").GetDateTime().Should().BeCloseTo(DateTime.UtcNow.AddDays(7), TimeSpan.FromMinutes(1));
    }

    [PostgresFact]
    public async Task OnlyMembersWhoCanEdit_SaveRuns()
    {
        await using var factory = new ChaoxApiFactory(
            new Dictionary<string, string?>
            {
                ["Storage:Provider"] = "s3", ["Storage:Bucket"] = "chaox", ["Storage:S3:Endpoint"] = "http://127.0.0.1:1"
            },
            services =>
            {
                RunsApiTests.Replace(services, new FakeCloudRunner(), new InMemoryObjectStorage());
            });
        var alice = factory.SignedIn("user|alice");
        var bob = factory.SignedIn("user|bob");
        var simulation = await alice.CreateSimulationIdAsync(source: Source, isPublic: true);

        (await factory.Anonymous().PostAsync($"/api/simulations/{simulation}/runs/upload", Recording())).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        (await bob.PostAsync($"/api/simulations/{simulation}/runs/upload", Recording())).StatusCode.Should().Be(HttpStatusCode.NotFound);
        var upload = await alice.PostAsync($"/api/simulations/{simulation}/runs/upload", Recording());
        upload.StatusCode.Should().Be(HttpStatusCode.Created);
        var run = (await upload.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        (await alice.PostAsync($"/api/simulations/{simulation}/versions", null)).EnsureSuccessStatusCode();
        (await bob.GetAsync($"/api/runs/{run}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await bob.GetAsync($"/api/runs/{run}/files/run.json")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await bob.GetItemsAsync($"/api/simulations/{simulation}/runs")).GetArrayLength().Should().Be(0);
    }

    [PostgresFact]
    public async Task WhoMaySaveARun_IsDecidedBeforeTheUploadIsRead()
    {
        // A non-member's oversized or malformed upload is 404 (not 413 or 400): nothing of it was read.
        await using var factory = new ChaoxApiFactory(
            new Dictionary<string, string?>
            {
                ["Storage:Provider"] = "s3", ["Storage:Bucket"] = "chaox", ["Storage:S3:Endpoint"] = "http://127.0.0.1:1",
                ["Runs:Upload:MaxMegabytes"] = "1"
            },
            services =>
            {
                RunsApiTests.Replace(services, new FakeCloudRunner(), new InMemoryObjectStorage());
            });
        var alice = factory.SignedIn("user|alice");
        var bob = factory.SignedIn("user|bob");
        var simulation = await alice.CreateSimulationIdAsync(source: Source, isPublic: true);
        var big = new byte[3 * 1024 * 1024];
        big[0] = 0x1f;
        big[1] = 0x8b;

        (await bob.PostAsync($"/api/simulations/{simulation}/runs/upload", Recording(chunk: big))).StatusCode.Should().Be(HttpStatusCode.NotFound);
        var valueOnly = new MultipartFormDataContent { { new StringContent("web"), "origin" } };
        (await bob.PostAsync($"/api/simulations/{simulation}/runs/upload", valueOnly)).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await alice.PostAsync($"/api/simulations/{simulation}/runs/upload", Recording(chunk: big))).StatusCode.Should().Be(HttpStatusCode.RequestEntityTooLarge);
    }

    [PostgresFact]
    public async Task ARecordingWithManyChunks_IsStoredWhole()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync(source: Source);

        var response = await client.PostAsync($"/api/simulations/{simulation}/runs/upload", WithChunks(40));

        response.StatusCode.Should().Be(HttpStatusCode.Created);
        var id = (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        storage.Objects.Keys.Count(k => k.StartsWith($"s3://chaox/runs/{id}/frames/", StringComparison.Ordinal)).Should().Be(40);
        for (var i = 0; i < 40; i++)
            Encoding.UTF8.GetString(Gunzip(storage.Objects[$"s3://chaox/runs/{id}/frames/{i:D6}.cxf.gz"].Bytes)).Should().Be($"CXF1 chunk {i}");
        Encoding.UTF8.GetString(storage.Objects[$"s3://chaox/runs/{id}/sim.py"].Bytes).Should().Be(Source);
    }

    [PostgresFact]
    public async Task ALargeFile_IsStreamedToStorage_AndOnlySmallOnesAreCopiedIntoMemory()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync(source: Source);
        var metrics = new byte[9 * 1024 * 1024];
        "step,t,name,value\n"u8.CopyTo(metrics);
        Random.Shared.NextBytes(metrics.AsSpan(32));

        var response = await client.PostAsync($"/api/simulations/{simulation}/runs/upload", Recording(metrics: metrics));

        response.StatusCode.Should().Be(HttpStatusCode.Created);
        var id = (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        storage.Objects[$"s3://chaox/runs/{id}/metrics.csv"].Bytes.Should().Equal(metrics);
        storage.UploadedFromMemory[$"s3://chaox/runs/{id}/metrics.csv"].Should().BeFalse("over 8 MiB, it is streamed from the form");
        storage.UploadedFromMemory[$"s3://chaox/runs/{id}/frames/000000.cxf.gz"].Should().BeTrue();
        storage.UploadedFromMemory[$"s3://chaox/runs/{id}/run.json"].Should().BeTrue();
    }

    [PostgresFact]
    public async Task ARecordingWithMoreChunksThanAnyRunMakes_IsRefused()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync(source: Source);

        var response = await client.PostAsync($"/api/simulations/{simulation}/runs/upload", WithChunks(201));

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await response.Content.ReadAsStringAsync()).Should().Contain("too many files");
        storage.Objects.Should().BeEmpty();
    }

    /// <summary>A valid recording whose frames are in <paramref name="count"/> chunks.</summary>
    private static MultipartFormDataContent WithChunks(int count)
    {
        var content = Recording(omit: "frames/000000.cxf.gz", manifest: m =>
        {
            var chunks = new JsonArray();
            for (var i = 0; i < count; i++)
                chunks.Add(new JsonObject { ["file"] = $"frames/{i:D6}.cxf.gz", ["first_step"] = i, ["last_step"] = i, ["frames"] = 1 });
            m["frames"] = new JsonObject { ["count"] = count, ["chunks"] = chunks };
        });
        for (var i = 0; i < count; i++)
            content.Add(new ByteArrayContent(Gzip($"CXF1 chunk {i}")), $"frames/{i:D6}.cxf.gz", $"{i:D6}.cxf.gz");
        return content;
    }

    private static byte[] Gunzip(byte[] bytes)
    {
        using var gzip = new GZipStream(new MemoryStream(bytes), CompressionMode.Decompress);
        using var buffer = new MemoryStream();
        gzip.CopyTo(buffer);
        return buffer.ToArray();
    }

    /// <summary>A small, valid C4 recording of <see cref="Source"/> as multipart form data, one part per file.</summary>
    public static MultipartFormDataContent Recording(
        string? omit = null,
        (string Path, byte[] Bytes)? extra = null,
        byte[]? chunk = null,
        Action<JsonObject>? manifest = null,
        string? rawManifest = null,
        byte[]? source = null,
        byte[]? metrics = null)
    {
        var sim = source ?? Encoding.UTF8.GetBytes(Source);
        var runJson = new JsonObject
        {
            ["format"] = "chaox-run/1", ["chaox"] = "0.3.0", ["python"] = "3.14.0", ["platform"] = "emscripten",
            ["packages"] = new JsonObject { ["numpy"] = "2.4.6" }, ["filename"] = "sim.py", ["code_sha256"] = Sha(sim),
            ["params"] = new JsonObject { ["n"] = 5 }, ["seed"] = 42, ["steps"] = 3, ["dt"] = 0.1, ["record_every"] = 1,
            ["status"] = "completed", ["steps_completed"] = 3, ["t"] = 0.3, ["started_at"] = "2026-11-02T10:00:00Z",
            ["duration_seconds"] = 0.2, ["summary"] = new JsonObject { ["x"] = 1 }, ["error"] = null,
            ["channels"] = new JsonObject { ["order"] = new JsonArray("x"), ["items"] = new JsonObject() },
            ["frames"] = new JsonObject
            {
                ["count"] = 4,
                ["chunks"] = new JsonArray(new JsonObject { ["file"] = "frames/000000.cxf.gz", ["first_step"] = 0, ["last_step"] = 3, ["frames"] = 4 })
            },
            ["metrics"] = new JsonObject { ["file"] = "metrics.csv", ["rows"] = 3, ["names"] = new JsonArray("x") },
            ["logs"] = new JsonObject { ["file"] = "logs.jsonl", ["entries"] = 0, ["truncated"] = false }
        };
        manifest?.Invoke(runJson);

        var files = new List<(string, byte[])>
        {
            ("run.json", Encoding.UTF8.GetBytes(rawManifest ?? runJson.ToJsonString())),
            ("sim.py", sim),
            ("metrics.csv", metrics ?? "step,t,name,value\n1,0.1,x,1\n2,0.2,x,1\n3,0.3,x,1\n"u8.ToArray()),
            ("logs.jsonl", []),
            ("frames/000000.cxf.gz", chunk ?? Gzip("CXF1"))
        };
        if (extra is { } more)
            files.Add(more);

        var content = new MultipartFormDataContent();
        foreach (var (path, bytes) in files.Where(f => f.Item1 != omit))
            content.Add(new ByteArrayContent(bytes), path, Path.GetFileName(path));
        return content;
    }

    private static MultipartFormDataContent WithValue(MultipartFormDataContent content)
    {
        content.Add(new StringContent("web"), "origin");
        return content;
    }

    private static byte[] Gzip(string text)
    {
        using var buffer = new MemoryStream();
        using (var gzip = new GZipStream(buffer, CompressionLevel.Fastest))
            gzip.Write(Encoding.UTF8.GetBytes(text));
        return buffer.ToArray();
    }

    private static string Sha(string text) => Sha(Encoding.UTF8.GetBytes(text));

    private static string Sha(byte[] bytes) => Convert.ToHexStringLower(SHA256.HashData(bytes));
}
