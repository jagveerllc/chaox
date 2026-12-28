using System.Globalization;
using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Chaox.Application.Agents;
using Chaox.Application.Common;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.IntegrationTests.Mcp;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Runs;
using Chaox.Infrastructure.Database;
using FluentAssertions;
using Jagveer.Platform.Runtime.Downloads;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Parquet;
using Xunit;

namespace Chaox.Api.IntegrationTests.Runs;

/// <summary>
/// <c>GET /api/runs/{id}/files/metrics.parquet</c> (C17): metrics.csv as Parquet, generated on each request from the
/// stored CSV, with the access, signed links and headers of the other run files. It is never stored or uploaded.
/// </summary>
public class MetricsParquetApiTests
{
    private static async Task<List<(long Step, double T, string Name, double? Value)>> RowsAsync(byte[] parquet)
    {
        await using var reader = await ParquetReader.CreateAsync(new MemoryStream(parquet));
        var fields = reader.Schema.DataFields;
        var rows = new List<(long, double, string, double?)>();
        for (var g = 0; g < reader.RowGroupCount; g++)
        {
            using var group = reader.OpenRowGroupReader(g);
            var n = (int)group.RowCount;
            var steps = new long[n];
            var times = new double[n];
            var names = new string[n];
            var values = new double?[n];
            await group.ReadAsync<long>(fields[0], steps);
            await group.ReadAsync<double>(fields[1], times);
            await group.ReadAsync(fields[2], names);
            await group.ReadAsync<double>(fields[3], values);
            for (var i = 0; i < n; i++)
                rows.Add((steps[i], times[i], names[i], values[i]));
        }
        return rows;
    }

    private static async Task<(ChaoxApiFactory Factory, HttpClient Client, InMemoryObjectStorage Storage, Guid Run)> EndedRunAsync(
        string? metricsCsv = null, string? plan = null, Dictionary<string, string?>? settings = null)
    {
        var storage = new InMemoryObjectStorage();
        var factory = RunsApiTests.Factory(new FakeCloudRunner(), settings, storage);
        if (plan is not null) factory.Plan = plan;
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        storage.PutRecording(run);
        if (metricsCsv is not null)
            storage.Objects[$"s3://chaox/runs/{run}/metrics.csv"] = (Encoding.UTF8.GetBytes(metricsCsv), "text/csv");
        (await Callbacks.PostAsync(client, run, new { runId = run, status = "completed", durationSeconds = 1, outputUri = $"s3://chaox/runs/{run}" }))
            .EnsureSuccessStatusCode();
        return (factory, client, storage, run);
    }

    /// <summary>At the plan's downloads, and at the end of a visitor's share where the plan has no such limit.</summary>
    [PostgresTheory]
    [InlineData(0, "download-limit")]
    [InlineData(null, "rate-limited")]
    public async Task RefusedDownloads_DoNotFetchMetricsOrStreamAnExport(int? limitMb, string code)
    {
        var (factory, _, storage, run) = await EndedRunAsync(plan: limitMb is { } limit ? TestClaims.Limited("monthly_delivery_mb", limit) : null,
            settings: new() { ["RateLimits:VisitorDownloadsMb"] = "512" });
        await using var dispose = factory;
        var anonymous = factory.Anonymous();
        if (limitMb is null)
        {
            await using var scope = factory.Services.CreateAsyncScope();
            foreach (var workspace in await scope.ServiceProvider.GetRequiredService<ChaoxDbContext>().Workspaces.Select(w => w.ExternalId).ToListAsync())
                factory.Services.GetRequiredService<VisitorShares>().TryTake("unknown", workspace, null, long.MaxValue / 2).Should().BeTrue();
        }
        var links = factory.Services.GetRequiredService<ISignedLinks>();
        var query = new RunDataRequest(false, null, 1, true, 100000).ToQuery();
        storage.Downloaded.Clear();
        foreach (var path in new[] { RunFiles.Address(run, RunFiles.MetricsParquet), $"/api/runs/{run:D}/data?{query}" })
        {
            var refused = await anonymous.GetAsync(new Uri(links.Create(path)).PathAndQuery);
            refused.StatusCode.Should().Be(HttpStatusCode.TooManyRequests);
            (await refused.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString().Should().Be(code);
        }
        storage.Downloaded.Should().NotContain(uri => uri.EndsWith("/metrics.csv"));
    }

    [PostgresFact]
    public async Task MetricsParquet_IsGeneratedFromTheCsv_WithTheHeadersOfEveryRunFile()
    {
        var (factory, client, _, run) = await EndedRunAsync("step,t,name,value\n0,0,S,99\n0,0,\"mean, speed\",\n1,0.5,S,98.5\n");
        await using var _ = factory;

        var response = await client.GetAsync($"/api/runs/{run}/files/metrics.parquet");

        response.StatusCode.Should().Be(HttpStatusCode.OK);
        response.Content.Headers.ContentType!.ToString().Should().Be("application/vnd.apache.parquet");
        response.Content.Headers.ContentEncoding.Should().BeEmpty();
        response.Headers.GetValues("Content-Security-Policy").Single().Should().Be("default-src 'none'; sandbox");
        response.Headers.GetValues("X-Content-Type-Options").Single().Should().Be("nosniff");
        response.Content.Headers.ContentDisposition!.ToString().Should().Be("attachment; filename=\"metrics.parquet\"");
        response.Headers.CacheControl!.Private.Should().BeTrue();
        response.Headers.Contains("Access-Control-Allow-Origin").Should().BeFalse("unsigned answers keep the API's CORS policy");
        var bytes = await response.Content.ReadAsByteArrayAsync();
        Encoding.ASCII.GetString(bytes[..4]).Should().Be("PAR1");
        (await RowsAsync(bytes)).Should().Equal((0L, 0.0, "S", 99.0), (0L, 0.0, "mean, speed", null), (1L, 0.5, "S", 98.5));
    }

    [PostgresFact]
    public async Task ALargeCsv_IsConvertedWhole()
    {
        var csv = new StringBuilder("step,t,name,value\n");
        for (var step = 0; step < 60_000; step++)
        {
            var t = (step * 0.1).ToString("R", CultureInfo.InvariantCulture);
            csv.Append(CultureInfo.InvariantCulture, $"{step},{t},x,{(step % 5 == 0 ? "" : step * 2)}\n{step},{t},y,1\n");
        }
        var (factory, client, _, run) = await EndedRunAsync(csv.ToString());
        await using var _ = factory;

        var rows = await RowsAsync(await client.GetByteArrayAsync($"/api/runs/{run}/files/metrics.parquet"));

        rows.Should().HaveCount(120_000);
        rows[^2].Should().Be((59_999L, 59_999 * 0.1, "x", 119_998.0));
        rows.Count(r => r.Value is null).Should().Be(12_000);
    }

    [PostgresFact]
    public async Task AStoredObjectOfThatName_IsNeverServed()
    {
        var (factory, client, storage, run) = await EndedRunAsync();
        await using var _ = factory;
        storage.Objects[$"s3://chaox/runs/{run}/metrics.parquet"] = ("<script>planted</script>"u8.ToArray(), "text/html");

        var bytes = await client.GetByteArrayAsync($"/api/runs/{run}/files/metrics.parquet");

        Encoding.UTF8.GetString(bytes).Should().NotContain("planted");
        (await RowsAsync(bytes)).Should().Equal((1L, 0.5, "x", 1.0)); // from metrics.csv
    }

    [PostgresFact]
    public async Task WithoutMetricsCsv_OrARecording_OrTheRun_ItIsNotFound()
    {
        var (factory, client, storage, run) = await EndedRunAsync();
        await using var _ = factory;
        storage.Objects.TryRemove($"s3://chaox/runs/{run}/metrics.csv", out var __);

        (await client.GetAsync($"/api/runs/{run}/files/metrics.parquet")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await client.GetAsync($"/api/runs/{Guid.NewGuid()}/files/metrics.parquet")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await client.GetAsync($"/api/runs/{run}/files/METRICS.PARQUET")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await client.GetAsync($"/api/runs/{run}/files/frames/metrics.parquet")).StatusCode.Should().Be(HttpStatusCode.NotFound);

        var running = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());
        storage.PutRecording(running);
        (await client.GetAsync($"/api/runs/{running}/files/metrics.parquet")).StatusCode.Should().Be(HttpStatusCode.NotFound,
            "a run that hasn't ended has no recording yet");
    }

    [PostgresFact]
    public async Task AStorageFailure_Is503_WithoutItsDetails()
    {
        var (factory, client, storage, run) = await EndedRunAsync();
        await using var _ = factory;
        storage.FailReads = true;

        var response = await client.GetAsync($"/api/runs/{run}/files/metrics.parquet");

        response.StatusCode.Should().Be(HttpStatusCode.ServiceUnavailable);
        (await response.Content.ReadAsStringAsync()).Should().NotContain("secret").And.NotContain("s3://");
    }

    [PostgresFact]
    public async Task PrivateRuns_AreForMembers_AndSignedLinksServeItToAnyone()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = ApiKeyTests.OidcFactory(runner, storage: storage);
        McpTools.CompleteRuns(factory, runner, storage);
        var alice = factory.SignedIn("user|alice", TestClaims.Team("owner"));
        var vera = factory.SignedIn("user|vera", TestClaims.Team("viewer"));
        var bob = factory.SignedIn("user|bob");
        var anonymous = factory.Anonymous();
        const string team = "lab";
        var id = (await (await alice.PostAsJsonAsync($"/api/workspaces/{team}/runs", new { source = McpTools.Source }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        var path = $"/api/runs/{id}/files/metrics.parquet";

        (await vera.GetAsync(path)).StatusCode.Should().Be(HttpStatusCode.OK, "a Viewer reads the workspace's runs");
        (await bob.GetAsync(path)).StatusCode.Should().Be(HttpStatusCode.NotFound, "not a member");
        (await anonymous.GetAsync(path)).StatusCode.Should().Be(HttpStatusCode.NotFound);

        var links = factory.Services.GetRequiredService<ISignedLinks>();
        var link = new Uri(links.Create(RunFiles.Address(id, RunFiles.MetricsParquet)));
        var signed = await anonymous.GetAsync(link.PathAndQuery);
        signed.StatusCode.Should().Be(HttpStatusCode.OK);
        signed.Headers.GetValues("Access-Control-Allow-Origin").Should().Equal("*");
        signed.Headers.GetValues("X-Content-Type-Options").Should().Equal("nosniff");
        signed.Headers.GetValues("Content-Security-Policy").Single().Should().Be("default-src 'none'; sandbox");
        (await RowsAsync(await signed.Content.ReadAsByteArrayAsync())).Should().HaveCount(150 + 75);

        // A link to metrics.csv isn't one to metrics.parquet, and the other way round.
        var csvLink = System.Web.HttpUtility.ParseQueryString(new Uri(links.Create(RunFiles.Address(id, RunFiles.Metrics))).Query);
        (await anonymous.GetAsync($"{path}?exp={csvLink["exp"]}&sig={csvLink["sig"]}")).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        var parquetLink = System.Web.HttpUtility.ParseQueryString(link.Query);
        (await anonymous.GetAsync($"/api/runs/{id}/files/metrics.csv?exp={parquetLink["exp"]}&sig={parquetLink["sig"]}"))
            .StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await anonymous.GetAsync($"{path}?exp={parquetLink["exp"]}")).StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }

    [PostgresFact]
    public async Task AnUploadedMetricsParquet_IsRefused()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync(source: RunUploadApiTests.Source);

        var response = await client.PostAsync($"/api/simulations/{simulation}/runs/upload",
            RunUploadApiTests.Recording(extra: ("metrics.parquet", "PAR1"u8.ToArray())));

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("detail").GetString().Should().Contain("not a recording file");
        storage.Objects.Should().BeEmpty();
    }

    [PostgresFact]
    public async Task TheRoute_IsLimited_BecauseEachRequestConvertsTheFileAgain()
    {
        await using var factory = new ChaoxApiFactory();
        var client = factory.CreateClient();
        var statuses = new List<HttpStatusCode>();
        while (statuses.Count < 200 && !statuses.Contains(HttpStatusCode.TooManyRequests))
            statuses.Add((await client.GetAsync($"/api/runs/{Guid.NewGuid()}/files/metrics.parquet")).StatusCode);

        statuses.Should().StartWith(HttpStatusCode.NotFound).And.EndWith(HttpStatusCode.TooManyRequests);
    }
}
