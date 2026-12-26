using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.TestSupport;
using FluentAssertions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Runs;

/// <summary>
/// <c>GET /api/runs/{id}/files/{path}</c>: a recording's files, streamed from object storage with the right types and
/// safe headers, and nothing else (no other names, no traversal, nothing of a run that has no recording).
/// </summary>
public class RunFilesApiTests
{
    [PostgresTheory]
    [InlineData("run.json", "application/json")]
    [InlineData("sim.py", "text/plain; charset=utf-8")]
    [InlineData("metrics.csv", "text/csv; charset=utf-8")]
    [InlineData("frames/000000.cxf.gz", "application/gzip")]
    public async Task RecordingFiles_AreStreamed_WithTheirTypes(string path, string contentType)
    {
        var (factory, client, storage, run) = await EndedRunAsync();
        await using var _ = factory;

        var response = await client.GetAsync($"/api/runs/{run}/files/{path}");

        response.StatusCode.Should().Be(HttpStatusCode.OK);
        response.Content.Headers.ContentType!.ToString().Should().Be(contentType);
        response.Content.Headers.ContentEncoding.Should().BeEmpty("the player decompresses frame chunks itself");
        response.Content.Headers.ContentLength.Should().Be(storage.Objects[$"s3://chaox/runs/{run}/{path}"].Bytes.Length);
        (await response.Content.ReadAsByteArrayAsync()).Should().Equal(storage.Objects[$"s3://chaox/runs/{run}/{path}"].Bytes);
        response.Headers.GetValues("Content-Security-Policy").Single().Should().Contain("sandbox").And.Contain("default-src 'none'");
        response.Headers.GetValues("X-Content-Type-Options").Single().Should().Be("nosniff");
        response.Content.Headers.ContentDisposition!.DispositionType.Should().Be("attachment");
        response.Headers.CacheControl!.Private.Should().BeTrue();
        response.Headers.CacheControl.NoStore.Should().BeFalse("an ended run's files never change");
    }

    [PostgresTheory]
    [InlineData("events.json")]
    [InlineData("logs.txt")]
    [InlineData("frames/000000.cxf")]
    [InlineData("frames/0.cxf.gz")]
    [InlineData("frames%2F000000.cxf.gz")]
    [InlineData("frames/..%2Frun.json")]
    [InlineData("..%2F..%2Fother%2Frun.json")]
    [InlineData("%2E%2E/run.json")]
    [InlineData("sim.py%20")]
    [InlineData("RUN.JSON")]
    [InlineData("run.json/")]
    [InlineData("")]
    public async Task OtherPaths_AreNotFound_WithoutTouchingStorage(string path)
    {
        var (factory, client, storage, run) = await EndedRunAsync();
        await using var _ = factory;
        storage.Objects[$"s3://chaox/runs/{run}/events.json"] = ("[]"u8.ToArray(), null);
        storage.Objects["s3://chaox/other/run.json"] = ("secret"u8.ToArray(), null);

        var response = await client.GetAsync($"/api/runs/{run}/files/{path}");

        response.StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await response.Content.ReadAsStringAsync()).Should().NotContain("secret");
    }

    [PostgresFact]
    public async Task RecordingRemovedAfterLookup_IsNotFound()
    {
        var (factory, client, storage, run) = await EndedRunAsync();
        await using var _ = factory;
        var url = $"/api/runs/{run}/files/run.json";
        var uri = $"s3://chaox/runs/{run}/run.json";
        (await client.GetByteArrayAsync(url)).Should().Equal(storage.Objects[uri].Bytes);

        storage.BeforeDownload = (key, body) => storage.DeleteAsync(key);
        var response = await client.GetAsync(url);

        storage.Objects.Should().NotContainKey(uri);
        response.StatusCode.Should().Be(HttpStatusCode.NotFound);
        response.Content.Headers.ContentDisposition.Should().BeNull();
        response.Content.Headers.ContentType!.MediaType.Should().Be("application/problem+json");
    }

    [PostgresFact]
    public async Task RecordingStorageFailureBeforeWriting_ReturnsUnavailable()
    {
        var (factory, client, storage, run) = await EndedRunAsync();
        await using var _ = factory;
        storage.BeforeDownload = (uri, body) => throw new IOException("private storage detail");

        var response = await client.GetAsync($"/api/runs/{run}/files/metrics.csv");

        response.StatusCode.Should().Be(HttpStatusCode.ServiceUnavailable);
        response.Content.Headers.ContentDisposition.Should().BeNull();
        response.Content.Headers.ContentType!.MediaType.Should().Be("application/problem+json");
        (await response.Content.ReadAsStringAsync()).Should().NotContain("private storage detail");
    }

    [PostgresFact]
    public async Task RecordingStorageFailureAfterWriting_AbortsTheStream()
    {
        var (factory, client, storage, run) = await EndedRunAsync();
        await using var _ = factory;
        var interrupt = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        storage.BeforeDownload = async (uri, body) =>
        {
            await body.WriteAsync(storage.Objects[uri].Bytes.AsMemory(0, 1));
            await body.FlushAsync();
            await interrupt.Task.WaitAsync(TimeSpan.FromSeconds(10));
            throw new IOException("storage disconnected");
        };

        using var response = await client.GetAsync($"/api/runs/{run}/files/run.json", HttpCompletionOption.ResponseHeadersRead);
        await using var stream = await response.Content.ReadAsStreamAsync();
        (await stream.ReadAsync(new byte[1])).Should().Be(1);
        interrupt.SetResult();
        await Assert.ThrowsAnyAsync<IOException>(() => stream.CopyToAsync(Stream.Null));
    }

    [PostgresFact]
    public async Task AFileTheRecordingDoesntHave_IsNotFound()
    {
        var (factory, client, _, run) = await EndedRunAsync();
        await using var __ = factory;

        (await client.GetAsync($"/api/runs/{run}/files/logs.jsonl")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await client.GetAsync($"/api/runs/{run}/files/frames/000099.cxf.gz")).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [PostgresTheory]
    [InlineData("running")]
    [InlineData("error")]
    [InlineData("canceled")]
    public async Task ARunWithoutARecording_ServesNothing(string status)
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        storage.PutRecording(run);
        if (status == "canceled")
            await client.PostAsync($"/api/runs/{run}/cancel", null);
        else
            await Callbacks.PostAsync(client, run, new { runId = run, status, outputUri = $"s3://chaox/runs/{run}" });

        (await client.GetAsync($"/api/runs/{run}/files/run.json")).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [PostgresFact]
    public async Task FilesOfAnUnknownRun_AreNotFound()
    {
        var (factory, client, _, _) = await EndedRunAsync();
        await using var __ = factory;

        (await client.GetAsync($"/api/runs/{Guid.NewGuid()}/files/run.json")).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    private static async Task<(ChaoxApiFactory Factory, HttpClient Client, InMemoryObjectStorage Storage, Guid Run)> EndedRunAsync()
    {
        var storage = new InMemoryObjectStorage();
        var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        storage.PutRecording(run);
        (await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", durationSeconds = 1, outputUri = $"s3://chaox/runs/{run}" }))
            .EnsureSuccessStatusCode();
        (await client.GetFromJsonAsync<JsonElement>($"/api/runs/{run}")).GetProperty("hasRecording").GetBoolean().Should().BeTrue();
        return (factory, client, storage, run);
    }
}
