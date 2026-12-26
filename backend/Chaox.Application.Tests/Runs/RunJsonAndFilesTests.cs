using System.Text;
using System.Text.Json;
using Chaox.Application.Runs;
using Chaox.Application.Storage;
using Chaox.Domain.Runs;
using Xunit;

namespace Chaox.Application.Tests.Runs;

/// <summary>
/// The JSON a run carries (parameter values in; summaries and errors from user code, size-checked), the recording paths
/// the API serves and accepts, and <c>run.json</c> parsing.
/// </summary>
public sealed class RunJsonAndFilesTests
{
    private static JsonElement Json(string json) => JsonDocument.Parse(json).RootElement.Clone();

    [Fact]
    public void Params_AreAnObjectOfNumbersBooleansAndText()
    {
        Assert.Equal("{}", RunJson.NormalizeParams(null, out _));
        Assert.Equal("{}", RunJson.NormalizeParams(Json("null"), out _));
        Assert.Equal("""{"n":3,"wrap":true,"layout":"grid","r":0.5}""",
            RunJson.NormalizeParams(Json("""{ "n": 3, "wrap": true, "layout": "grid", "r": 0.5 }"""), out _));

        Assert.Null(RunJson.NormalizeParams(Json("""{"n":1,"n":2}"""), out var duplicate));
        Assert.NotNull(duplicate);
        Assert.Null(RunJson.NormalizeChanges(Json("""[{"step":1,"params":{"a":1,"a":2}}]"""), out var nestedDuplicate));
        Assert.NotNull(nestedDuplicate);
        Assert.Null(RunJson.NormalizeParams(Json("[1]"), out var notObject));
        Assert.Contains("object", notObject);
        Assert.Null(RunJson.NormalizeParams(Json("""{"n":{"nested":1}}"""), out var nested));
        Assert.Contains("'n'", nested);
        Assert.Null(RunJson.NormalizeParams(Json("""{"n":[1,2]}"""), out _));
        Assert.Null(RunJson.NormalizeParams(Json($$"""{"s":"{{new string('x', RunJson.MaxParamsLength)}}"}"""), out var big));
        Assert.Contains("16384", big);
    }

    [Fact]
    public void Changes_AreAListOfStepsAndNewValues()
    {
        Assert.Equal("""[{"step":120,"params":{"density":0.6,"wrap":false}}]""",
            RunJson.NormalizeChanges(Json("""[ { "step": 120, "params": { "density": 0.6, "wrap": false } } ]"""), out var none));
        Assert.Null(none);
        foreach (var nothing in new JsonElement?[] { null, Json("null"), Json("[]") })
        {
            Assert.Null(RunJson.NormalizeChanges(nothing, out var error));
            Assert.Null(error);
        }
    }

    [Theory]
    [InlineData("""{"step":1,"params":{"a":1}}""", "list")]
    [InlineData("""[1]""", "step and params")]
    [InlineData("""[{"step":1}]""", "step and params")]
    [InlineData("""[{"step":1,"params":{}}]""", "step and params")]
    [InlineData("""[{"step":1,"params":{"a":1},"note":"x"}]""", "step and params")]
    [InlineData("""[{"step":0,"params":{"a":1}}]""", "1 to 1000000")]
    [InlineData("""[{"step":1000001,"params":{"a":1}}]""", "1 to 1000000")]
    [InlineData("""[{"step":1.5,"params":{"a":1}}]""", "whole number")]
    [InlineData("""[{"step":7,"params":{"a":[1]}}]""", "The change at step 7: Parameter 'a'")]
    public void OtherChanges_AreRefused_WithAReason(string json, string reason)
    {
        Assert.Null(RunJson.NormalizeChanges(Json(json), out var error));
        Assert.Contains(reason, error);
    }

    [Fact]
    public void Changes_AreCapped()
    {
        static JsonElement Steps(int count, string value = "1") =>
            Json($"[{string.Join(',', Enumerable.Range(1, count).Select(i => $$"""{"step":{{i}},"params":{"a":{{value}} } }"""))}]");

        Assert.NotNull(RunJson.NormalizeChanges(Steps(RunJson.MaxChanges), out _));
        Assert.Null(RunJson.NormalizeChanges(Steps(RunJson.MaxChanges + 1), out var many));
        Assert.Contains("1000 steps", many);
        Assert.Null(RunJson.NormalizeChanges(Steps(RunJson.MaxChanges, $"\"{new string('x', 200)}\""), out var large));
        Assert.Contains("131072", large);
    }

    [Theory]
    [InlineData("{}", """{"n":30,"wrap":true}""", """{"n":30,"wrap":true}""")]
    [InlineData("""{"n":5}""", """{"n":30,"wrap":true}""", """{"n":5,"wrap":true}""")]
    [InlineData("""{"n":5}""", """{"wrap":[1]}""", """{"n":5}""")]
    [InlineData("""{"n":5}""", "7", """{"n":5}""")]
    public void TheRecordingsParams_FillWhatTheRunWasNotGiven(string given, string recorded, string used) =>
        Assert.Equal(used, RunJson.WithRecordedParams(given, Json(recorded)));

    [Fact]
    public void Summaries_AreKeptOnlyWhenTheyAreSmallObjects()
    {
        Assert.Equal("""{"b":1,"a":2}""", RunJson.Summary(Json("""{"b": 1, "a": 2}""")));
        Assert.Null(RunJson.Summary(Json("[1,2]")));
        Assert.Null(RunJson.Summary(Json("""{"a":{"b":1,"b":2}}""")));
        Assert.Null(RunJson.Summary(null));
        Assert.Null(RunJson.Summary(Json($$"""{"x":"{{new string('x', RunJson.MaxSummaryLength)}}"}""")));
    }

    [Fact]
    public void Errors_AreObjects_CutDownToTheirMessageWhenTooLarge()
    {
        Assert.Equal("""{"phase":"step","message":"boom","line":3}""", RunJson.Error(Json("""{"phase":"step","message":"boom","line":3}""")));
        Assert.Equal("""{"message":"Out of memory"}""", RunJson.Error(Json("\"Out of memory\"")));
        var huge = RunJson.Error(Json($$"""{"message":"m","traceback":"{{new string('t', RunJson.MaxErrorLength)}}"}"""));
        Assert.Equal("""{"message":"m"}""", huge);
        Assert.Null(RunJson.Error(Json("42")));
        Assert.Equal("""{"message":"b"}""", RunJson.Error(Json("""{"message":"a","message":"b"}""")));
        Assert.True(RunJson.ErrorMessage(new string('x', 10_000)).Length < 4100);
    }

    [Theory]
    [InlineData("0.3.0", true)]
    [InlineData("0.3.0rc1", true)]
    [InlineData("0.0.0-dev+abc", true)]
    [InlineData("", false)]
    [InlineData(".3", false)]
    [InlineData("0.3.0\n", false)]
    [InlineData("0.3.0 beta", false)]
    [InlineData("<script>", false)]
    [InlineData("123456789012345678901234567890123", false)]
    public void RuntimeVersions_AreShortVersionStrings(string version, bool valid)
    {
        Assert.Equal(valid, RunJson.IsRuntimeVersion(version));
    }

    [Theory]
    [InlineData("run.json", true)]
    [InlineData("sim.py", true)]
    [InlineData("metrics.csv", true)]
    [InlineData("logs.jsonl", true)]
    [InlineData("frames/000000.cxf.gz", true)]
    [InlineData("frames/000123456.cxf.gz", true)]
    [InlineData("frames/00000.cxf.gz", false)]
    [InlineData("frames/0000000000.cxf.gz", false)]
    [InlineData("frames/000000.cxf.gz\n", false)]
    [InlineData("frames/../run.json", false)]
    [InlineData("../run.json", false)]
    [InlineData("./run.json", false)]
    [InlineData("/run.json", false)]
    [InlineData("frames\\000000.cxf.gz", false)]
    [InlineData("frames%2F000000.cxf.gz", false)]
    [InlineData("frames/000000.cxf", false)]
    [InlineData("RUN.JSON", false)]
    [InlineData("run.json/", false)]
    [InlineData("events.json", false)]
    [InlineData("metrics.parquet", false)]
    [InlineData("", false)]
    [InlineData(null, false)]
    public void OnlyRecordingPaths_AreAllowed(string? path, bool allowed)
    {
        Assert.Equal(allowed, RunFiles.IsAllowed(path));
    }

    [Theory]
    [InlineData("metrics.parquet", true, true)]
    [InlineData("metrics.csv", false, true)]
    [InlineData("frames/000000.cxf.gz", false, true)]
    [InlineData("METRICS.PARQUET", false, false)]
    [InlineData("frames/metrics.parquet", false, false)]
    [InlineData("logs.parquet", false, false)]
    [InlineData(null, false, false)]
    public void MetricsParquet_IsServedAsAGeneratedFile_NeverAsAStoredOne(string? path, bool generated, bool served)
    {
        // Generated files are served (and signable), but not accepted in uploads or read from storage (IsAllowed).
        Assert.Equal(generated, RunFiles.IsGenerated(path));
        Assert.Equal(served, RunFiles.IsServed(path));
        if (generated)
            Assert.False(RunFiles.IsAllowed(path));
    }

    [Theory]
    [InlineData("run.json", "application/json")]
    [InlineData("sim.py", "text/plain; charset=utf-8")]
    [InlineData("metrics.csv", "text/csv; charset=utf-8")]
    [InlineData("logs.jsonl", "application/x-ndjson")]
    [InlineData("frames/000000.cxf.gz", "application/gzip")]
    [InlineData("metrics.parquet", "application/vnd.apache.parquet")]
    public void Files_AreServedAsTypesBrowsersDontRun(string path, string contentType)
    {
        Assert.Equal(contentType, RunFiles.ContentType(path));
    }

    [Fact]
    public void RunOutput_IsOnlyTheRunsOwnPrefix_InTheConfiguredBucket()
    {
        var storage = new StorageOptions { Provider = StorageProvider.S3, Bucket = "chaox" };
        var run = Guid.NewGuid();

        Assert.True(RunFiles.IsRunOutput(null, run, storage));
        Assert.True(RunFiles.IsRunOutput($"s3://chaox/runs/{run}", run, storage));
        Assert.True(RunFiles.IsRunOutput($"s3://chaox/runs/{run}/", run, storage));
        Assert.True(RunFiles.IsRunOutput($"s3://chaox/runs/{run}/run.json", run, storage));
        Assert.False(RunFiles.IsRunOutput($"gs://chaox/runs/{run}", run, storage));
        Assert.False(RunFiles.IsRunOutput($"S3://chaox/runs/{run}", run, storage));
        Assert.False(RunFiles.IsRunOutput($"s3://other/runs/{run}", run, storage));
        Assert.False(RunFiles.IsRunOutput($"s3://chaox/runs/{Guid.NewGuid()}", run, storage));
        Assert.False(RunFiles.IsRunOutput($"s3://chaox/runs/{run}-evil", run, storage));
        Assert.False(RunFiles.IsRunOutput($"s3://chaox/builds/{run}", run, storage));
        Assert.False(RunFiles.IsRunOutput($"s3://chaox/runs/{run}", run, new StorageOptions()));
    }

    [Fact]
    public void Manifest_ReadsWhatTheApiUses_AndIgnoresTheRest()
    {
        var manifest = RunManifest.Parse(Encoding.UTF8.GetBytes("""
            {"format":"chaox-run/1","chaox":"0.3.0","python":"3.14.2","code_sha256":"abc","params":{"n":3},"seed":7,
             "steps":600,"dt":0.1,"record_every":2,"status":"time_limit","steps_completed":420,
             "started_at":"2026-11-02T10:00:00Z","duration_seconds":4.2,"summary":{"m":1},"error":null,
             "frames":{"count":211,"chunks":[{"file":"frames/000000.cxf.gz"},{"file":"frames/000001.cxf.gz"}]},
             "metrics":{"file":"metrics.csv","rows":600},"logs":{"file":"logs.jsonl"},"extra":{"ignored":true}}
            """), out var error);

        Assert.Null(error);
        Assert.NotNull(manifest);
        Assert.Equal("0.3.0", manifest!.RuntimeVersion);
        Assert.Equal(RunStatus.TimeLimit, manifest.Status);
        Assert.Equal(7, manifest.Seed);
        Assert.Equal(600, manifest.Steps);
        Assert.Equal(0.1, manifest.Dt);
        Assert.Equal(2, manifest.RecordEvery);
        Assert.Equal(420, manifest.StepsCompleted);
        Assert.Equal(new DateTime(2026, 11, 2, 10, 0, 0, DateTimeKind.Utc), manifest.StartedAtUtc);
        Assert.Equal(DateTimeKind.Utc, manifest.StartedAtUtc!.Value.Kind);
        Assert.Equal(4.2, manifest.DurationSeconds);
        Assert.Equal(["frames/000000.cxf.gz", "frames/000001.cxf.gz"], manifest.ChunkFiles);
        Assert.Equal("metrics.csv", manifest.MetricsFile);
        Assert.Equal("logs.jsonl", manifest.LogsFile);
    }

    [Theory]
    [InlineData("not json", "valid JSON")]
    [InlineData("[]", "object")]
    [InlineData("""{"format":"chaox-run/2"}""", "chaox-run/1")]
    [InlineData("""{"status":"completed"}""", "chaox-run/1")]
    public void Manifest_RefusesWhatIsntAChaoxRun(string json, string reason)
    {
        Assert.Null(RunManifest.Parse(Encoding.UTF8.GetBytes(json), out var error));
        Assert.Contains(reason, error);
    }

    [Fact]
    public void Manifest_DropsBadValues_RatherThanTrustThem()
    {
        var manifest = RunManifest.Parse(Encoding.UTF8.GetBytes("""
            {"format":"chaox-run/1","chaox":"<b>0.3</b>","steps":-5,"dt":"fast","status":"exploded","steps_completed":-1}
            """), out _)!;

        Assert.Null(manifest.RuntimeVersion);
        Assert.Null(manifest.Steps);
        Assert.Null(manifest.Dt);
        Assert.Null(manifest.Status);
        Assert.Equal(0, manifest.StepsCompleted);
    }
}
