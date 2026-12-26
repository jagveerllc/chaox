using System.Globalization;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Usage;
using Chaox.Infrastructure.Simulations;
using Chaox.Infrastructure.Sweeps;
using Microsoft.Extensions.DependencyInjection;

namespace Chaox.Api.IntegrationTests.Sweeps;

/// <summary>Drives sweeps in tests: the scheduler's passes (the hosted services don't run there) and the runs' ends.</summary>
internal static class SweepTestSupport
{
    /// <summary>One scheduler pass, as the background service makes them.</summary>
    public static Task PassAsync(ChaoxApiFactory factory) =>
        factory.Services.GetRequiredService<SweepSchedulerService>().PassAsync(CancellationToken.None);

    /// <summary>Erases deleted and expired sweeps, as the background service does. Returns how many.</summary>
    public static Task<int> EraseAsync(ChaoxApiFactory factory) =>
        factory.Services.GetRequiredService<SweepRetentionSweeper>().SweepAsync(CancellationToken.None);

    /// <summary>
    /// Scheduler passes until the sweep has ended and none of its runs is going (or 20 s pass), then two more, which
    /// record the last runs and write the final results.
    /// </summary>
    public static async Task<JsonElement> DriveAsync(ChaoxApiFactory factory, HttpClient client, Guid sweepId)
    {
        var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(20);
        while (true)
        {
            await PassAsync(factory);
            var sweep = await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{sweepId}");
            if (sweep.GetProperty("status").GetString() is "completed" or "partial" or "canceled" or "failed" &&
                sweep.GetProperty("running").GetInt32() == 0)
            {
                await PassAsync(factory);
                await PassAsync(factory);
                return await client.GetFromJsonAsync<JsonElement>($"/api/sweeps/{sweepId}");
            }
            if (DateTime.UtcNow > deadline)
                throw new TimeoutException($"Sweep {sweepId} didn't end: {sweep}");
            await Task.Delay(50);
        }
    }

    /// <summary>
    /// Has the fake cloudrunner finish every run it takes, as <see cref="Mcp.McpTools.CompleteRuns"/> does, with a
    /// recording whose metric <c>level</c> ends at <c>n × seed</c> (ten steps) and a summary <c>{"final": n + seed}</c>,
    /// so each run of a sweep has its own numbers. <paramref name="status"/> picks the end (by params and seed).
    /// </summary>
    public static void CompleteRuns(
        ChaoxApiFactory factory, FakeCloudRunner runner, InMemoryObjectStorage storage, Func<JsonElement, long, string>? status = null)
    {
        runner.AfterRunCreated = id =>
        {
            var submission = runner.Submitted[id];
            using var parameters = JsonDocument.Parse(submission.ParamsJson);
            var values = parameters.RootElement.Clone();
            var n = values.TryGetProperty("n", out var nValue) ? nValue.GetDouble() : 1;
            var end = status?.Invoke(values, submission.Seed) ?? "completed";
            _ = Task.Run(async () =>
            {
                await Task.Delay(30);
                var level = n * submission.Seed;
                PutRecording(storage, id, level, end);
                await Callbacks.PostAsync(factory.CreateClient(), id, new
                {
                    runId = id, status = end, stepsCompleted = 10, durationSeconds = 1.5, cpuMillicores = 1000,
                    outputUri = $"s3://chaox/runs/{id}",
                    summary = new { final = n + submission.Seed },
                    error = end == "failed" ? new { phase = "step", message = "ZeroDivisionError: division by zero", line = 3 } : null
                });
            });
            return Task.CompletedTask;
        };
    }

    private static void PutRecording(InMemoryObjectStorage storage, Guid runId, double level, string status)
    {
        var prefix = $"s3://chaox/runs/{runId}/";
        var manifest = $$"""
            {"format": "chaox-run/1", "chaox": "0.3.0", "status": "{{status}}", "steps": 10, "steps_completed": 10, "dt": 1, "t": 10,
             "seed": 1, "params": {}, "channels": {"order": ["level"], "items": {"level": {"kind": "metric"} } },
             "frames": {"count": 0, "chunks": []}, "metrics": {"file": "metrics.csv", "rows": 10, "names": ["level"]},
             "logs": {"file": "logs.jsonl", "entries": 0, "truncated": false} }
            """;
        var metrics = new StringBuilder("step,t,name,value\n");
        for (var step = 0; step < 10; step++)
            metrics.Append(CultureInfo.InvariantCulture, $"{step},{step},level,{(step == 9 ? level : step).ToString(CultureInfo.InvariantCulture)}\n");
        storage.Objects[prefix + "run.json"] = (Encoding.UTF8.GetBytes(manifest), "application/json");
        storage.Objects[prefix + "sim.py"] = ("x"u8.ToArray(), "text/plain");
        storage.Objects[prefix + "metrics.csv"] = (Encoding.UTF8.GetBytes(metrics.ToString()), "text/csv");
        storage.Objects[prefix + "logs.jsonl"] = ([], "application/x-ndjson");
    }
}
