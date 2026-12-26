using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Application.Common;
using Chaox.Api.IntegrationTests.Mcp;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Agents;
using Chaox.Application.Runs;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Auth;

/// <summary>
/// The follow-ups to PR #39's review: data links for metric names that need escaping, body caps on the check and run
/// routes and the run result cache's bound.
/// </summary>
public class AgentFollowUpTests
{
    [PostgresFact]
    public async Task DataLinks_WorkForMetricNamesWithCommasAndPercents()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(runner: runner, storage: storage);
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());
        var run = Guid.Parse((await mcp.StructuredAsync("run_simulation", new { code = McpTools.Source, kind = "batch", wait_seconds = 0 }))["run_id"]!.GetValue<string>());
        McpTools.PutRecording(storage, run);
        storage.Objects[$"s3://chaox/runs/{run}/metrics.csv"] = (Encoding.UTF8.GetBytes(
            "step,t,name,value\n0,0,\"a,b\",1\n0,0,50%,2\n0,0,x,3\n1,1,\"a,b\",4\n1,1,50%,5\n"), "text/csv");
        await Callbacks.PostAsync(factory.CreateClient(), run, new { runId = run, status = "completed", stepsCompleted = 2, outputUri = $"s3://chaox/runs/{run}" });
        var links = factory.Services.GetRequiredService<ISignedLinks>();
        var request = new RunDataRequest(false, new HashSet<string> { "a,b", "50%" }, 1, false, 100);

        var link = new Uri(links.Create($"/api/runs/{run}/data?{request.ToQuery()}"));
        var response = await factory.CreateClient().GetAsync(link.PathAndQuery);

        link.Query.Should().StartWith("?what=metrics&names=50%25,a%2Cb&");
        response.StatusCode.Should().Be(HttpStatusCode.OK);
        (await response.Content.ReadAsStringAsync()).Should().Be("step,t,name,value\n0,0,\"a,b\",1\n0,0,50%,2\n1,1,\"a,b\",4\n1,1,50%,5\n");
        // The escaped names are part of what is signed: decoding them, or dropping one, breaks the link.
        foreach (var changed in new[] { link.PathAndQuery.Replace("a%2Cb", "a,b"), link.PathAndQuery.Replace("50%25,", ""),
                                        link.PathAndQuery + "&extra=1" })
            (await factory.CreateClient().GetAsync(changed)).StatusCode.Should().Be(HttpStatusCode.Forbidden, changed);
    }

    [PostgresTheory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task TheCheckAndRunRoutes_TakeAtMost1MiB_AndUploadsMore(bool chunked)
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var slug = await client.PersonalSlugAsync();
        var simulation = await client.CreateSimulationIdAsync();
        var big = JsonSerializer.Serialize(new { source = "x = 1\n#" + new string('a', 2 * 1024 * 1024), kind = "batch" });

        async Task<HttpStatusCode> PostAsync(string path)
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, path);
            var bytes = Encoding.UTF8.GetBytes(big);
            request.Content = chunked ? new StreamContent(new UnseekableStream(bytes)) : new ByteArrayContent(bytes);
            request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
            using var response = await client.SendAsync(request);
            return response.StatusCode;
        }

        foreach (var path in new[] { $"/api/simulations/{simulation}/runs", $"/api/simulations/{simulation}/check",
                                     $"/api/workspaces/{slug}/runs", $"/api/workspaces/{slug}/check" })
            (await PostAsync(path)).Should().Be(HttpStatusCode.RequestEntityTooLarge, path);
        (await Task.WhenAll(Enumerable.Range(0, 12).Select(_ => PostAsync($"/api/workspaces/{slug}/check"))))
            .Should().AllSatisfy(status => status.Should().Be(HttpStatusCode.RequestEntityTooLarge));

        // Saved browser runs keep their own, larger limit: a 2 MB upload is read (and judged on its contents).
        using var upload = new MultipartFormDataContent();
        upload.Add(new ByteArrayContent(new byte[2 * 1024 * 1024]), "frames/000000.cxf.gz", "000000.cxf.gz");
        var uploaded = await client.PostAsync($"/api/simulations/{simulation}/runs/upload", upload);
        uploaded.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await uploaded.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be("invalid-recording");
    }

    [PostgresFact]
    public void TheRunResultCache_IsBounded()
    {
        using var cache = new RunResultCache();
        RunResults.RecordingSummary Summary(int chars) => new(
            new JsonObject(), new JsonObject { ["x"] = new string('v', chars) }, []);

        cache.Set((Guid.NewGuid(), "s3://chaox/runs/a"), Summary((int)RunResultCache.MaxEntryBytes + 10));
        cache.CurrentBytes.Should().Be(0, "an entry over 2 MiB isn't kept");

        var keys = Enumerable.Range(0, 40).Select(_ => (Guid.NewGuid(), (string?)"s3://chaox/runs/b")).ToList();
        foreach (var key in keys)
            cache.Set(key, Summary(1024 * 1024));

        cache.CurrentBytes.Should().BeLessThanOrEqualTo(RunResultCache.MaxBytes);
        cache.TryGet(keys[0], out _).Should().BeFalse("older entries made room");
        cache.TryGet(keys[^1], out _).Should().BeTrue("the newest result is kept");
        keys.Count(k => cache.TryGet(k, out _)).Should().BeInRange(1, (int)(RunResultCache.MaxBytes / (1024 * 1024)));
    }

    /// <summary>A body with no known length, so it is sent chunked.</summary>
    private sealed class UnseekableStream(byte[] bytes) : MemoryStream(bytes)
    {
        public override bool CanSeek => false;
    }
}
