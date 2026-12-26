using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.TestSupport;
using FluentAssertions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Runs;

/// <summary>
/// <c>POST /api/runs/{id}/callback</c> (C10 RunStatus, signed): what a valid report does, and which ones are refused.
/// The signature rules themselves are in <c>CallbackAuthTests</c>; races with other writers in <c>RunTransitionTests</c>.
/// </summary>
public class RunCallbackApiTests
{
    [PostgresFact]
    public async Task ReportsMoveTheRunForward_AndRepeatsAndLateOnesChangeNothing()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());

        (await Callbacks.PostAsync(client, run, new { runId = run, status = "queued" })).StatusCode.Should().Be(HttpStatusCode.OK);
        (await Callbacks.PostAsync(client, run, new { runId = run, status = "running", startedAt = DateTime.UtcNow.AddSeconds(-2) }))
            .StatusCode.Should().Be(HttpStatusCode.OK);
        var running = await client.GetFromJsonAsync<JsonElement>($"/api/runs/{run}");
        running.GetProperty("status").GetString().Should().Be("running");
        running.GetProperty("startedAtUtc").GetDateTime().Should().BeCloseTo(DateTime.UtcNow.AddSeconds(-2), TimeSpan.FromSeconds(1));

        var completed = new
        {
            runId = run, status = "completed", stepsCompleted = 600, durationSeconds = 9, cpuMillicores = 1000,
            outputUri = $"s3://chaox/runs/{run}", summary = new { infected = 120 }
        };
        (await Callbacks.PostAsync(client, run, completed)).StatusCode.Should().Be(HttpStatusCode.OK);
        (await Callbacks.PostAsync(client, run, completed)).StatusCode.Should().Be(HttpStatusCode.OK, "the cloudrunner retries");
        (await Callbacks.PostAsync(client, run, new { runId = run, status = "running" })).StatusCode.Should().Be(HttpStatusCode.OK);
        (await Callbacks.PostAsync(client, run, new { runId = run, status = "error", error = new { message = "late" } }))
            .StatusCode.Should().Be(HttpStatusCode.OK);

        var ended = await client.GetFromJsonAsync<JsonElement>($"/api/runs/{run}");
        ended.GetProperty("status").GetString().Should().Be("completed");
        ended.GetProperty("summary").GetProperty("infected").GetInt32().Should().Be(120);
        ended.GetProperty("error").ValueKind.Should().Be(JsonValueKind.Null);
        factory.Meter.Charged("cloud_cpu_seconds").Should().Equal(9);
    }

    [PostgresFact]
    public async Task AnEndBeforeItWasReportedRunning_IsTaken()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());

        (await Callbacks.PostAsync(client, run, new
        {
            runId = run, status = "failed", stepsCompleted = 0,
            error = new { phase = "load", message = "SyntaxError: invalid syntax", line = 2 }
        })).StatusCode.Should().Be(HttpStatusCode.OK);

        var failed = await client.GetFromJsonAsync<JsonElement>($"/api/runs/{run}");
        failed.GetProperty("status").GetString().Should().Be("failed");
        failed.GetProperty("error").GetProperty("phase").GetString().Should().Be("load");
        failed.GetProperty("hasRecording").GetBoolean().Should().BeFalse("it reported no output: its code didn't load");
    }

    [PostgresTheory]
    [InlineData("gs://chaox/runs/{id}")]
    [InlineData("s3://other-bucket/runs/{id}")]
    [InlineData("s3://chaox/runs/00000000-0000-0000-0000-000000000000")]
    [InlineData("s3://chaox/builds/{id}")]
    public async Task OutputOutsideTheRunsPrefix_IsRejected(string outputUri)
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());

        var response = await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", outputUri = outputUri.Replace("{id}", run.ToString()) });

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await client.GetFromJsonAsync<JsonElement>($"/api/runs/{run}")).GetProperty("status").GetString().Should().Be("queued");
    }

    [PostgresFact]
    public async Task AnUnknownStatus_IsRejected_AndAnUnknownRunIs404()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        var unknown = Guid.NewGuid();

        (await Callbacks.PostAsync(client, run, new { runId = run, status = "Succeeded" })).StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await Callbacks.PostAsync(client, unknown, new { runId = unknown, status = "completed" })).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [PostgresFact]
    public async Task ABrowserRun_TakesNoCallbacks()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var uploaded = await (await client.PostAsync($"/api/simulations/{simulation}/runs/upload", RunUploadApiTests.Recording()))
            .Content.ReadFromJsonAsync<JsonElement>();
        var run = uploaded.GetProperty("id").GetGuid();

        (await Callbacks.PostAsync(client, run, new { runId = run, status = "error" })).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [PostgresFact]
    public async Task OversizedSummariesAndErrors_AreCutDown()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var huge = new string('x', 100_000);
        var runs = new List<Guid>();
        foreach (var status in new[] { "completed", "failed" })
        {
            var run = await RunsApiTests.StartBatchAsync(client, simulation);
            runs.Add(run);
            (await Callbacks.PostAsync(client, run, new
            {
                runId = run, status, durationSeconds = 1, outputUri = $"s3://chaox/runs/{run}",
                summary = new { blob = huge }, error = new { message = "boom", traceback = huge }
            })).StatusCode.Should().Be(HttpStatusCode.OK);
        }

        var completed = await client.GetFromJsonAsync<JsonElement>($"/api/runs/{runs[0]}");
        completed.GetProperty("summary").ValueKind.Should().Be(JsonValueKind.Null, "a summary that large isn't kept");
        var failed = await client.GetFromJsonAsync<JsonElement>($"/api/runs/{runs[1]}");
        failed.GetProperty("error").GetRawText().Should().Be("""{"message":"boom"}""");
    }
}
