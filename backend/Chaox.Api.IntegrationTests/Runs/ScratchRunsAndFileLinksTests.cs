using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.IntegrationTests.Mcp;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Common;
using Chaox.Application.Runs;
using Chaox.Infrastructure.Usage;
using FluentAssertions;
using Jagveer.Platform.Runtime.Accounts;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Runs;

/// <summary>
/// Scratch runs (C13): code run in a workspace without a simulation, members only, metered, limited and kept like any
/// run. Signed file links: one file of one run, to anyone holding the link until it expires, with CORS open.
/// </summary>
public class ScratchRunsAndFileLinksTests
{
    [PostgresFact]
    public async Task AScratchRun_IsAnOrdinaryRunOfTheWorkspace_WithoutASimulation()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(runner, null, storage);
        factory.Plan = TestClaims.Limited("run_retention_days", 7);
        McpTools.CompleteRuns(factory, runner, storage);
        var client = factory.CreateClient();
        var slug = await client.PersonalSlugAsync();
        var simulation = await client.CreateSimulationIdAsync();
        (await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch" })).EnsureSuccessStatusCode();

        var response = await client.PostAsJsonAsync($"/api/workspaces/{slug}/runs", new { source = McpTools.Source, seed = 4, @params = new { n = 2 } });

        response.StatusCode.Should().Be(HttpStatusCode.Created);
        var run = await response.Content.ReadFromJsonAsync<JsonElement>();
        response.Headers.Location!.ToString().Should().Be($"/api/runs/{run.GetProperty("id").GetGuid()}");
        run.GetProperty("simulationId").ValueKind.Should().Be(JsonValueKind.Null);
        run.GetProperty("simulationVersionId").ValueKind.Should().Be(JsonValueKind.Null);
        run.GetProperty("origin").GetString().Should().Be("web");
        run.GetProperty("status").GetString().Should().Be("completed");
        run.GetProperty("expiresAtUtc").GetDateTime().Should().BeCloseTo(DateTime.UtcNow.AddDays(7), TimeSpan.FromMinutes(1));
        var id = run.GetProperty("id").GetGuid();
        runner.Submitted[id].Source.Should().Be(McpTools.Source);

        (await client.GetIdsAsync($"/api/workspaces/{slug}/runs?scratch=true")).Should().Equal(id);
        (await client.GetIdsAsync($"/api/workspaces/{slug}/runs")).Should().HaveCount(2);
        (await client.GetAsync($"/api/runs/{id}/files/run.json")).StatusCode.Should().Be(HttpStatusCode.OK);

        // Metered like any server run.
        factory.Meter.Committed.Should().HaveCount(2, "both server runs were charged");
        (await client.DeleteAsync($"/api/runs/{id}")).StatusCode.Should().Be(HttpStatusCode.NoContent);
    }

    [PostgresFact]
    public async Task AScratchRun_NeedsSource_AndTheWorkspacesLimits()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        await using var noServerRuns = RunsApiTests.Factory(new FakeCloudRunner());
        noServerRuns.Plan = TestClaims.Limited("max_run_minutes", 0);
        var client = factory.CreateClient();
        var slug = await client.PersonalSlugAsync();
        var limited = noServerRuns.CreateClient();

        (await client.PostAsJsonAsync($"/api/workspaces/{slug}/runs", new { kind = "batch" })).StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await client.PostAsJsonAsync($"/api/workspaces/{slug}/runs", new { source = "", kind = "batch" })).StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await client.PostAsJsonAsync($"/api/workspaces/{slug}/runs", new { source = McpTools.Source, kind = "batch" })).StatusCode.Should().Be(HttpStatusCode.Accepted);
        var refused = await limited.PostAsJsonAsync($"/api/workspaces/{await limited.PersonalSlugAsync()}/runs", new { source = McpTools.Source });
        refused.StatusCode.Should().Be(HttpStatusCode.PaymentRequired);
        (await refused.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be("limit-reached");
    }

    [PostgresFact]
    public async Task ScratchRuns_AreForMembersOnly()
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

        (await vera.GetAsync($"/api/runs/{id}")).StatusCode.Should().Be(HttpStatusCode.OK, "a Viewer reads the workspace's runs");
        (await vera.GetAsync($"/api/runs/{id}/files/metrics.csv")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await vera.GetItemsAsync($"/api/workspaces/{team}/runs?scratch=true")).GetArrayLength().Should().Be(1);
        (await vera.PostAsJsonAsync($"/api/workspaces/{team}/runs", new { source = McpTools.Source })).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await vera.PostAsync($"/api/runs/{id}/cancel", null)).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await vera.DeleteAsync($"/api/runs/{id}")).StatusCode.Should().Be(HttpStatusCode.Forbidden);

        foreach (var outsider in new[] { bob, anonymous })
        {
            (await outsider.GetAsync($"/api/runs/{id}")).StatusCode.Should().BeOneOf(HttpStatusCode.NotFound, HttpStatusCode.Unauthorized);
            (await outsider.GetAsync($"/api/runs/{id}/files/run.json")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        }
        (await bob.GetAsync($"/api/workspaces/{team}/runs")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await bob.PostAsJsonAsync($"/api/workspaces/{team}/runs", new { source = McpTools.Source })).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await bob.DeleteAsync($"/api/runs/{id}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [PostgresFact]
    public async Task ASignedLink_ServesThatOneFile_ToAnyone_UntilItExpires()
    {
        var time = new MutableTime(DateTimeOffset.UtcNow);
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = ApiKeyTests.OidcFactory(runner, time: time, storage: storage);
        McpTools.CompleteRuns(factory, runner, storage);
        var ada = factory.SignedIn("user|ada");
        var id = (await (await ada.PostAsJsonAsync($"/api/workspaces/{await ada.PersonalSlugAsync()}/runs", new { source = McpTools.Source }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        var links = factory.Services.GetRequiredService<ISignedLinks>();
        var anyone = factory.CreateClient();

        var link = new Uri(links.Create(RunFiles.Address(id, "metrics.csv")));
        var response = await anyone.GetAsync(link.PathAndQuery);

        response.StatusCode.Should().Be(HttpStatusCode.OK);
        response.Headers.GetValues("Access-Control-Allow-Origin").Should().Equal("*");
        response.Headers.GetValues("X-Content-Type-Options").Should().Equal("nosniff");
        response.Content.Headers.ContentDisposition!.ToString().Should().Be("attachment; filename=\"metrics.csv\"");
        response.Headers.GetValues("Content-Security-Policy").Single().Should().Be("default-src 'none'; sandbox");
        (await response.Content.ReadAsStringAsync()).Should().StartWith("step,t,name,value\n");
        // Without the signature, the run is still private.
        (await anyone.GetAsync($"/api/runs/{id}/files/metrics.csv")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await ada.GetAsync($"/api/runs/{id}/files/metrics.csv")).Headers.Contains("Access-Control-Allow-Origin").Should().BeFalse(
            "unsigned answers keep the API's CORS policy");

        var query = System.Web.HttpUtility.ParseQueryString(link.Query);
        var exp = query["exp"]!;
        var sig = query["sig"]!;
        async Task<HttpStatusCode> FetchAsync(string path) => (await anyone.GetAsync(path)).StatusCode;
        (await FetchAsync($"/api/runs/{id}/files/logs.jsonl?exp={exp}&sig={sig}")).Should().Be(HttpStatusCode.Forbidden, "another file");
        (await FetchAsync($"/api/runs/{Guid.NewGuid()}/files/metrics.csv?exp={exp}&sig={sig}")).Should().Be(HttpStatusCode.Forbidden, "another run");
        (await FetchAsync($"/api/runs/{id}/files/metrics.csv?exp={long.Parse(exp) + 1}&sig={sig}")).Should().Be(HttpStatusCode.Forbidden, "another expiry");
        (await FetchAsync($"/api/runs/{id}/files/metrics.csv?exp={exp}&sig={sig[..^2]}AA")).Should().Be(HttpStatusCode.Forbidden, "a changed signature");
        (await FetchAsync($"/api/runs/{id}/files/metrics.csv?exp={exp}")).Should().Be(HttpStatusCode.Forbidden, "no signature");
        (await FetchAsync($"/api/runs/{id}/files/metrics.csv?sig={sig}")).Should().Be(HttpStatusCode.Forbidden, "no expiry");

        time.Now = time.Now.AddMinutes(15).AddSeconds(1);
        var expired = await anyone.GetAsync(link.PathAndQuery);
        expired.StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await expired.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be("invalid-file-link");
    }
}
