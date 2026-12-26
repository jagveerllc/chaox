using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Database;
using Chaox.Api.IntegrationTests.DataFiles;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.Sweeps;
using Chaox.Api.IntegrationTests.TestSupport;
using FluentAssertions;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Storage;

/// <summary>
/// What a workspace's data files and recordings may take together (its plan's <c>storage_mb</c>) and how much of them is
/// downloaded in a month (<c>monthly_delivery_mb</c>): what counts, on a real PostgreSQL, and what is refused.
/// </summary>
public class WorkspaceStorageTests
{
    private const int Mega = 1024 * 1024;

    /// <summary>After every step the workspace is said to use exactly what lies in storage.</summary>
    [PostgresFact]
    public async Task EveryStoredObjectCounts_Once_UntilItIsGone()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(runner, storage: storage);
        SweepTestSupport.CompleteRuns(factory, runner, storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync(source: RunUploadApiTests.Source);
        var steps = new List<long> { 0 };

        async Task CountedAsync(string step)
        {
            var used = await StoredAsync(client);
            used.Should().Be(storage.Objects.Where(o => !o.Key.Contains("/sweeps/")).Sum(o => (long)o.Value.Bytes.Length), step);
            used.Should().NotBe(steps[^1], step);
            steps.Add(used);
        }

        (await PutAsync(client, simulation, "a.csv", "the same bytes")).EnsureSuccessStatusCode();
        await CountedAsync("a data file");
        var one = steps[^1];
        (await PutAsync(client, simulation, "b.csv", "the same bytes")).EnsureSuccessStatusCode();
        (await client.PostAsync($"/api/simulations/{simulation}/versions", null)).EnsureSuccessStatusCode();
        (await StoredAsync(client)).Should().Be(one, "two names and two versions of the same bytes are one object");
        (await PutAsync(client, simulation, "b.csv", "other bytes, only in the draft")).EnsureSuccessStatusCode();
        await CountedAsync("a second file");

        (await client.PostAsync($"/api/simulations/{simulation}/runs/upload", RunUploadApiTests.Recording())).EnsureSuccessStatusCode();
        await CountedAsync("a saved run");
        var sweep = (await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps", new { axes = new { n = new[] { 1, 2 } }, seeds = 1 }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        (await SweepTestSupport.DriveAsync(factory, client, sweep)).GetProperty("status").GetString().Should().Be("completed");
        await CountedAsync("the runs of a sweep");
        (await client.DeleteAsync($"/api/simulations/{simulation}/data/b.csv")).EnsureSuccessStatusCode();
        (await StoredAsync(client)).Should().Be(steps[^1], "the sweep still has the file that the draft lost");
        (await client.DeleteAsync($"/api/sweeps/{sweep}")).EnsureSuccessStatusCode();
        await SweepTestSupport.EraseAsync(factory);
        await CountedAsync("the sweep is gone, and with it its runs and its file");

        (await client.PostAsJsonAsync($"/api/simulations/{simulation}/fork", new { })).EnsureSuccessStatusCode();
        await CountedAsync("a copy has its own files");
        (await client.DeleteAsync($"/api/simulations/{simulation}")).EnsureSuccessStatusCode();
        (await StoredAsync(client)).Should().Be(steps[^1], "a deleted simulation can still be restored");
        (await client.DeleteAsync($"/api/simulations/{simulation}?permanent=true")).EnsureSuccessStatusCode();
        (await factory.EraseSimulationsAsync()).Should().Be(1);
        await CountedAsync("only the copy is left");
        steps[^1].Should().Be(one);
    }

    [PostgresFact]
    public async Task WithoutRoom_NothingMoreIsStored()
    {
        var storage = new InMemoryObjectStorage();
        var runner = new FakeCloudRunner();
        await using var factory = RunsApiTests.Factory(runner, storage: storage);
        factory.Plan = TestClaims.Limited("storage_mb", 1);
        var client = factory.CreateClient();
        await LeaveRoomAsync(client, 100);
        var simulation = await client.CreateSimulationIdAsync(source: RunUploadApiTests.Source);
        (await PutAsync(client, simulation, "a.csv", new string('a', 60))).EnsureSuccessStatusCode();
        var stored = storage.Objects.Count;

        await RefusedAsync(await PutAsync(client, simulation, "b.csv", new string('b', 41)));
        await RefusedAsync(await client.PostAsync($"/api/simulations/{simulation}/runs/upload", RunUploadApiTests.Recording()));
        using var chunked = new HttpRequestMessage(HttpMethod.Post, $"/api/simulations/{simulation}/runs/upload")
        {
            Content = RunUploadApiTests.Recording()
        };
        chunked.Headers.TransferEncodingChunked = true;
        await RefusedAsync(await client.SendAsync(chunked));
        await RefusedAsync(await client.PostAsJsonAsync($"/api/simulations/{simulation}/fork", new { }));
        storage.Objects.Should().HaveCount(stored);

        // A run doesn't know what it will record: it starts while there is any room.
        (await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch" })).EnsureSuccessStatusCode();
        (await PutAsync(client, simulation, "b.csv", new string('b', 40))).EnsureSuccessStatusCode();
        await RefusedAsync(await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch" }));
        runner.Submitted.Should().ContainSingle();

        (await client.DeleteAsync($"/api/simulations/{simulation}/data/a.csv")).EnsureSuccessStatusCode();
        (await client.PostAsJsonAsync($"/api/simulations/{simulation}/fork", new { })).EnsureSuccessStatusCode();
    }

    [PostgresFact]
    public async Task ASweepThatFillsTheStorage_EndsPartial_AndKeepsItsResults()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(runner, storage: storage);
        factory.Plan = TestClaims.Limited("storage_mb", 1);
        SweepTestSupport.CompleteRuns(factory, runner, storage);
        var client = factory.CreateClient();
        await LeaveRoomAsync(client, 700);
        var simulation = await client.CreateSimulationIdAsync();

        var id = (await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps", new { axes = new { n = Enumerable.Range(1, 30) }, seeds = 1 }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        var ended = await SweepTestSupport.DriveAsync(factory, client, id);

        ended.GetProperty("status").GetString().Should().Be("partial");
        ended.GetProperty("done").GetInt32().Should().BeInRange(1, 29);
        ended.GetProperty("error").GetProperty("code").GetString().Should().Be("limit-reached");
        ended.GetProperty("error").GetProperty("message").GetString().Should().StartWith("The sweep stopped early, keeping its results: There is no room");
    }

    [PostgresFact]
    public async Task WithoutALimit_ThereIsAlwaysRoom()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        (await PutAsync(client, simulation, "a.csv", new string('a', 2 * Mega))).EnsureSuccessStatusCode();
        (await StoredAsync(client)).Should().Be(2 * Mega);
        (await factory.CreateClient().GetAsync("/api/workspaces/someone-else/files/usage")).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    /// <summary>Visitors stop at the plan's downloads, members at twice as many. A signed link is a visitor's.</summary>
    [PostgresFact]
    public async Task TheMonthsDownloads_StopVisitorsFirst()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        factory.Plan = TestClaims.Limited("monthly_delivery_mb", 1);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync(isPublic: true);
        (await PutAsync(client, simulation, "a.csv", new string('a', 600 * 1024))).EnsureSuccessStatusCode();
        (await client.PostAsync($"/api/simulations/{simulation}/versions", null)).EnsureSuccessStatusCode();
        var visitor = factory.Anonymous();
        var file = $"/api/simulations/{simulation}/data/a.csv?version=1";

        var first = await visitor.GetAsync(file);
        first.EnsureSuccessStatusCode();
        var known = new HttpRequestMessage(HttpMethod.Get, file);
        known.Headers.IfNoneMatch.Add(first.Headers.ETag!);
        (await visitor.SendAsync(known)).StatusCode.Should().Be(HttpStatusCode.NotModified, "nothing is sent, so nothing counts");
        var refused = await visitor.GetAsync(file);
        refused.StatusCode.Should().Be(HttpStatusCode.TooManyRequests);
        refused.Headers.RetryAfter.Should().NotBeNull();
        (await refused.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString().Should().Be("download-limit");

        (await client.GetAsync(file)).EnsureSuccessStatusCode();
        (await client.GetAsync(file)).EnsureSuccessStatusCode();
        (await client.GetAsync(file)).StatusCode.Should().Be(HttpStatusCode.TooManyRequests);
        (await UsageAsync(client)).GetProperty("downloadedBytes").GetInt64().Should().BeInRange(3 * 600 * 1024, 2 * Mega);
    }

    [PostgresFact]
    public async Task RequestsForFiles_AreLimited()
    {
        await using var factory = new ChaoxApiFactory();
        var client = factory.CreateClient();
        var url = $"/api/simulations/{Guid.NewGuid()}/data/a.csv";
        var allowed = 0;
        while (allowed <= 120 && (await client.GetAsync(url)).StatusCode == HttpStatusCode.NotFound)
            allowed++;
        allowed.Should().Be(120);
    }

    /// <summary>A replay reads a recording in many small files, so 2,400 are allowed in a minute: too many to use them up here.</summary>
    [PostgresFact]
    public async Task RecordingsHaveALimitToo()
    {
        await using var factory = new ChaoxApiFactory();
        factory.Services.GetRequiredService<EndpointDataSource>().Endpoints
            .Single(e => e.Metadata.GetMetadata<IEndpointNameMetadata>()?.EndpointName == "GetRunFile")
            .Metadata.Should().Contain(m => m.ToString()!.Contains("recordings"));
    }

    private static async Task RefusedAsync(HttpResponseMessage response)
    {
        response.StatusCode.Should().Be(HttpStatusCode.PaymentRequired);
        var problem = await response.Content.ReadFromJsonAsync<JsonElement>();
        problem.GetProperty("code").GetString().Should().Be("limit-reached");
        problem.GetProperty("limit").GetString().Should().Be("storage_mb");
        problem.GetProperty("max").GetInt64().Should().Be(1);
    }

    /// <summary>Fills a plan of 1 MB up to its last bytes, in a simulation of its own.</summary>
    private static async Task LeaveRoomAsync(HttpClient client, int bytes) =>
        (await PutAsync(client, await client.CreateSimulationIdAsync(), "filler.csv", new string('x', Mega - bytes))).EnsureSuccessStatusCode();

    private static async Task<JsonElement> UsageAsync(HttpClient client) =>
        await client.GetFromJsonAsync<JsonElement>($"/api/workspaces/{await client.PersonalSlugAsync()}/files/usage");

    private static async Task<long> StoredAsync(HttpClient client) => (await UsageAsync(client)).GetProperty("storedBytes").GetInt64();

    private static Task<HttpResponseMessage> PutAsync(HttpClient client, Guid simulation, string name, string text) =>
        DataFilesApiTests.PutAsync(client, simulation, name, Encoding.UTF8.GetBytes(text));
}
