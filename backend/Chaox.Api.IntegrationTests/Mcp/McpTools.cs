using System.Globalization;
using System.Text;
using Chaox.Api.IntegrationTests.TestSupport;

namespace Chaox.Api.IntegrationTests.Mcp;

/// <summary>Sample code and recordings for the MCP tool tests.</summary>
internal static class McpTools
{
    public const string Source = """
        import chaox as cx

        params = cx.params(n=cx.integer(10, min=1, max=100))


        def setup(sim):
            sim.x = 0.0


        def step(sim, dt):
            sim.x += sim.rng.normal()
            cx.metric("x", sim.x)
        """;

    /// <summary>
    /// Has the fake cloudrunner finish every run it takes: it writes <see cref="PutRecording"/> under the run and posts
    /// the signed completion callback a moment later, as the real one does.
    /// </summary>
    public static void CompleteRuns(ChaoxApiFactory factory, FakeCloudRunner runner, InMemoryObjectStorage storage, int metricRows = 150, int logs = 30)
    {
        runner.AfterRunCreated = id =>
        {
            _ = Task.Run(async () =>
            {
                await Task.Delay(150);
                PutRecording(storage, id, metricRows, logs);
                await Callbacks.PostAsync(factory.CreateClient(), id, new
                {
                    runId = id, status = "completed", stepsCompleted = metricRows, durationSeconds = 2.5, cpuMillicores = 1000,
                    outputUri = $"s3://chaox/runs/{id}", summary = new { x = 1.5 }
                });
            });
            return Task.CompletedTask;
        };
    }

    /// <summary>
    /// A C4 recording with one metric <c>x</c> over <paramref name="metricRows"/> steps (value = step, and null at step 3),
    /// a second metric <c>y</c> on even steps, <paramref name="logs"/> log entries and one frame chunk.
    /// </summary>
    public static void PutRecording(InMemoryObjectStorage storage, Guid runId, int metricRows = 150, int logs = 30)
    {
        var prefix = $"s3://chaox/runs/{runId}/";
        var manifest = $$"""
            {"format": "chaox-run/1", "chaox": "0.3.0", "status": "completed", "steps": {{metricRows}}, "dt": 0.5, "record_every": 1,
             "steps_completed": {{metricRows}}, "t": {{(metricRows * 0.5).ToString(CultureInfo.InvariantCulture)}}, "seed": 7, "params": {"n": 10},
             "summary": {"x": 1.5}, "error": null,
             "channels": {"order": ["x", "y"], "items": {"x": {"kind": "metric", "group": null, "unit": null, "measured": {"t": [1], "values": [2]} }, "y": {"kind": "metric", "group": null, "unit": null} } },
             "frames": {"count": 1, "chunks": [{"file": "frames/000000.cxf.gz", "first_step": 0, "last_step": 0, "frames": 1}] },
             "metrics": {"file": "metrics.csv", "rows": {{metricRows + (metricRows + 1) / 2}}, "names": ["x", "y"]},
             "logs": {"file": "logs.jsonl", "entries": {{logs}}, "truncated": false} }
            """;
        var metrics = new StringBuilder("step,t,name,value\n");
        for (var step = 0; step < metricRows; step++)
        {
            var t = (step * 0.5).ToString(CultureInfo.InvariantCulture);
            metrics.Append(step).Append(',').Append(t).Append(",x,").Append(step == 3 ? string.Empty : step.ToString(CultureInfo.InvariantCulture)).Append('\n');
            if (step % 2 == 0)
                metrics.Append(step).Append(',').Append(t).Append(",y,").Append((step * 10).ToString(CultureInfo.InvariantCulture)).Append('\n');
        }
        var log = new StringBuilder();
        for (var i = 0; i < logs; i++)
            log.Append("{\"step\": ").Append(i).Append(", \"t\": ").Append((i * 0.5).ToString(CultureInfo.InvariantCulture))
                .Append(", \"level\": \"").Append(i % 10 == 9 ? "warn" : "info").Append("\", \"message\": \"entry ").Append(i).Append("\"}\n");

        storage.Objects[prefix + "run.json"] = (Encoding.UTF8.GetBytes(manifest), "application/json");
        storage.Objects[prefix + "sim.py"] = (Encoding.UTF8.GetBytes(Source), "text/plain");
        storage.Objects[prefix + "metrics.csv"] = (Encoding.UTF8.GetBytes(metrics.ToString()), "text/csv");
        storage.Objects[prefix + "logs.jsonl"] = (Encoding.UTF8.GetBytes(log.ToString()), "application/x-ndjson");
        storage.Objects[prefix + "frames/000000.cxf.gz"] = ([0x1f, 0x8b, 8, 0, 0, 0, 0, 0], "application/gzip");
    }
}
