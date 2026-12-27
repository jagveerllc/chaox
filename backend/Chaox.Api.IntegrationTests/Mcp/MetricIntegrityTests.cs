using System.Text;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Agents;
using Chaox.Application.Common;
using Chaox.Application.Sweeps;
using Chaox.Domain.Runs;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Mcp;

public class MetricIntegrityTests
{
    private static Run Recording(InMemoryObjectStorage storage)
    {
        var run = Run.Uploaded(Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid(), null, new string('a', 64), "{}", 7,
            new RunUploadReport(RunStatus.Completed, 2, 2, 0.5, 1, DateTime.UtcNow, 1, null, null, "0.3.0"),
            "s3://chaox/runs/x", null);
        McpTools.PutRecording(storage, run.Id, metricRows: 2); // two x rows and one y
        return run;
    }

    [PostgresFact]
    public async Task APartialMetricStreamCannotSupplyALastValueOrEnterTheCache()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(storage: storage);
        using var scope = factory.Services.CreateScope();
        var results = scope.ServiceProvider.GetRequiredService<RunResults>();
        var sweep = scope.ServiceProvider.GetRequiredService<SweepRunValues>();
        var run = Recording(storage);
        var key = $"s3://chaox/runs/{run.Id}/metrics.csv";
        const string first = "step,t,name,value\n0,0,x,5\n0,0,y,\n";
        foreach (var tail in new[]
        {
            null, "", "1,0.5,x,34", "0,0,x,34\n", "1,0.5,x,bad\n", "1,0.5, ,34\n", "1,0.5,x,1_0\n",
            "1,,x,34\n", "1,0.5,x,NaN\n", "1,0.5,x,0x12\n", "1,0.5,x,34\n\n", "3,0.5,x,34\n"
        })
        {
            if (tail is null)
                storage.Objects.TryRemove(key, out _);
            else
                storage.Objects[key] = (Encoding.UTF8.GetBytes(first + tail), "text/csv");
            var summary = await results.BuildAsync(run, null, default);
            summary["metrics"]!.AsObject().Should().BeEmpty();
            // The scheduler can retry a damaged or incomplete recording, as with any other read failure.
            var read = () => sweep.ReadAsync(run, ["x"], default);
            (await read.Should().ThrowAsync<ToolErrorException>()).Which.Code.Should().Be(ToolErrorCodes.Unavailable);
        }

        storage.Objects[key] = (Encoding.UTF8.GetBytes(first + "1,0.5,x,345\n"), "text/csv");
        var metrics = (await results.BuildAsync(run, null, default))["metrics"]!;
        metrics["x"]!["last"]!.GetValue<double>().Should().Be(345);
        metrics["y"]!["last"].Should().BeNull();
        var values = await sweep.ReadAsync(run, null, default);
        values["x"]!.GetValue<double>().Should().Be(345);
        values.ContainsKey("y").Should().BeTrue();
        values["y"].Should().BeNull();
    }

    [PostgresFact]
    public async Task AnEmptyRunDoesNotNeedAMetricFile()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(storage: storage);
        using var scope = factory.Services.CreateScope();
        var run = Recording(storage);
        var prefix = $"s3://chaox/runs/{run.Id}/";
        storage.Objects[prefix + "run.json"] = ("""{"steps":2,"dt":0.5,"steps_completed":2,"metrics":{"rows":0}}"""u8.ToArray(), "application/json");
        storage.Objects.TryRemove(prefix + "metrics.csv", out _);
        var summary = await scope.ServiceProvider.GetRequiredService<RunResults>().BuildAsync(run, null, default);
        summary["metrics"]!.AsObject().Should().BeEmpty();
        var values = await scope.ServiceProvider.GetRequiredService<SweepRunValues>().ReadAsync(run, null, default);
        SweepHorizon.Extract(values).Should().Be(new SweepHorizon(2, 2, 0.5));
        values.Should().BeEmpty();
    }

    [Fact]
    public async Task QuotedMetricNamesAndScientificNotationSurviveValidation()
    {
        var name = "with,quotes\" and\r\nnewlines " + string.Concat(Enumerable.Repeat("🧪", 170));
        var csv = $"step,t,name,value\r\n1,+.5,{Csv.Text(name)},-.34e+3\r\n";
        using var reader = new StringReader(csv);
        var section = new System.Text.Json.Nodes.JsonObject { ["rows"] = 1 };
        var rows = await RecordingRows.VerifiedMetricsAsync(reader, section, 1).ToListAsync();
        rows.Should().ContainSingle();
        rows[0].Name.Should().Be(name);
        rows[0].Value.Should().Be(-340);
    }

    [PostgresFact]
    public async Task FiniteReadingsHaveAFiniteMeanEvenWhenTheirSumOverflows()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(storage: storage);
        using var scope = factory.Services.CreateScope();
        var results = scope.ServiceProvider.GetRequiredService<RunResults>();
        var run = Recording(storage);
        storage.Objects[$"s3://chaox/runs/{run.Id}/metrics.csv"] =
            ("step,t,name,value\n0,0,x,1e308\n0,0,y,\n1,0.5,x,1e308\n"u8.ToArray(), "text/csv");
        var metrics = (await results.BuildAsync(run, null, default))["metrics"]!;
        metrics["x"]!["mean"]!.GetValue<double>().Should().Be(1e308);
        metrics["y"]!["mean"].Should().BeNull();
    }

    [PostgresFact]
    public async Task TheCsvPeopleDownload_StartsNoSpreadsheetFormula()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(storage: storage);
        using var scope = factory.Services.CreateScope();
        var exports = scope.ServiceProvider.GetRequiredService<RunDataExports>();
        var run = Recording(storage);
        var prefix = $"s3://chaox/runs/{run.Id}/";
        storage.Objects[prefix + "metrics.csv"] = ("step,t,name,value\n0,0,\"=HYPERLINK(\"\"x\"\")\",-5\n+1,=1+1,x,@2\n"u8.ToArray(), "text/csv");
        storage.Objects[prefix + "logs.jsonl"] = ("""{"step":0,"t":0,"level":"info","message":"@SUM(1)"}"""u8.ToArray(), "application/jsonl");

        async Task<string> Rows(bool logs) =>
            (string)(await exports.GetAsync(run, new RunDataRequest(logs, null, 1, false, 100), default))["data"]!;
        (await Rows(logs: false)).Should().EndWith("\n0,0,\"'=HYPERLINK(\"\"x\"\")\",-5\n1,,x,\n");
        (await Rows(logs: true)).Should().EndWith(",info,'@SUM(1)\n");
    }

    [PostgresFact]
    public async Task ALargeFileThatIsNoLongerRead_KeepsNobodyWaitingForStorage()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(storage: storage);
        using var scope = factory.Services.CreateScope();
        var run = Recording(storage);
        storage.Objects[$"s3://chaox/runs/{run.Id}/metrics.csv"] = (new byte[9 * 1024 * 1024], "text/csv");
        var stuck = new TaskCompletionSource();
        storage.BeforeDownload = (_, _) => stuck.Task;
        var open = await scope.ServiceProvider.GetRequiredService<RecordingFiles>().OpenAsync(run, "metrics.csv", default);
        var reader = (StreamReader)await open!(default);

        Task.Run(reader.Dispose).Wait(TimeSpan.FromSeconds(3)).Should().BeTrue("the download ends by itself");
        stuck.SetResult();
        reader.BaseStream.Invoking(stream => stream.Dispose()).Should().NotThrow("it is closed already");
    }
}
