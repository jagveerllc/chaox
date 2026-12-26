using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Api.IntegrationTests.DataFiles;
using Chaox.Api.IntegrationTests.Mcp;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Domain;
using Chaox.Domain.Users;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Users;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Auth;

/// <summary>
/// The agent surface's defences (the PR #39 security review): a token limited to one workspace is limited on
/// <c>/api</c> too; request bodies, rates and recordings are bounded; tokens are managed only by the web app's own
/// sign-in; publishing stays in the web app.
/// </summary>
public class AgentSecurityTests
{
    [PostgresFact]
    public async Task OnTheApi_ATokenForOneWorkspace_IsAMemberOfNoOther()
    {
        var runner = new FakeCloudRunner { CompleteOnSubmit = true };
        var storage = new InMemoryObjectStorage();
        await using var factory = ApiKeyTests.OidcFactory(runner, storage: storage);
        var alice = factory.SignedIn("user|alice", TestClaims.Team("owner"));
        const string personal = "alice";
        const string lab = "lab";
        var mine = await alice.CreateSimulationIdAsync(McpTools.Source);
        var published = await alice.CreateSimulationIdAsync(McpTools.Source, isPublic: true);
        (await alice.PostAsync($"/api/simulations/{published}/versions", null)).EnsureSuccessStatusCode();
        var labSim = (await (await alice.PostAsJsonAsync($"/api/workspaces/{lab}/simulations", new { name = "Lab sim", sourceCode = McpTools.Source }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        (await DataFilesApiTests.PutAsync(alice, mine, "mine.csv", "private"u8.ToArray())).EnsureSuccessStatusCode();
        (await DataFilesApiTests.PutAsync(alice, labSim, "lab.csv", "shared"u8.ToArray())).EnsureSuccessStatusCode();
        var myRun = await RunsApiTests.StartBatchAsync(alice, mine);
        storage.PutRecording(myRun);
        var myScratch = (await (await alice.PostAsJsonAsync($"/api/workspaces/{personal}/runs", new { source = McpTools.Source, kind = "batch" }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        var agent = ApiKeyTests.KeyClient(factory,
            await ApiKeyTests.MakeKeyAsync(alice, ["read", "run"], null, lab));

        // Only the token's workspace is listed, and only its content is a member's.
        (await agent.GetFromJsonAsync<JsonElement>("/api/workspaces")).EnumerateArray()
            .Select(w => w.GetProperty("slug").GetString()).Should().Equal(lab);
        (await agent.GetAsync($"/api/workspaces/{lab}/simulations")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await agent.GetAsync($"/api/simulations/{labSim}")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await agent.GetStringAsync($"/api/simulations/{labSim}/data/lab.csv")).Should().Be("shared");
        (await agent.PostAsJsonAsync($"/api/simulations/{labSim}/check", new { })).StatusCode.Should().Be(HttpStatusCode.OK);
        (await agent.PostAsJsonAsync($"/api/workspaces/{lab}/runs", new { source = McpTools.Source, kind = "batch" })).StatusCode
            .Should().Be(HttpStatusCode.Accepted);

        // Elsewhere it is a stranger: 404 for everything private, whatever the person's own role there.
        foreach (var (method, path) in new[]
                 {
                     ("GET", $"/api/workspaces/{personal}/simulations"),
                     ("GET", $"/api/workspaces/{personal}/runs?scratch=true"),
                     ("GET", $"/api/simulations/{mine}"),
                     ("GET", $"/api/simulations/{mine}/data"),
                     ("GET", $"/api/simulations/{mine}/data/mine.csv"),
                     ("GET", $"/api/simulations/{mine}/runs"),
                     ("GET", $"/api/runs/{myRun}"),
                     ("GET", $"/api/runs/{myRun}/files/run.json"),
                     ("GET", $"/api/runs/{myScratch}"),
                     ("POST", $"/api/simulations/{mine}/runs"),
                     ("POST", $"/api/simulations/{mine}/check"),
                     ("POST", $"/api/workspaces/{personal}/check"),
                     ("POST", $"/api/workspaces/{personal}/runs"),
                     ("POST", $"/api/runs/{myRun}/cancel")
                 })
        {
            using var request = new HttpRequestMessage(new HttpMethod(method), path);
            if (method == "POST")
                request.Content = JsonContent.Create(new { source = McpTools.Source, kind = "batch" });
            (await agent.SendAsync(request)).StatusCode.Should().Be(HttpStatusCode.NotFound, $"{method} {path}");
        }

        // Public content stays readable, as for anyone.
        (await agent.GetAsync($"/api/simulations/{published}")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await agent.GetAsync("/api/simulations")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await agent.PostAsJsonAsync($"/api/simulations/{published}/runs", new { kind = "batch" })).StatusCode.Should().Be(HttpStatusCode.NotFound);
        // The person, signed in, still has everything.
        (await alice.GetAsync($"/api/runs/{myRun}")).StatusCode.Should().Be(HttpStatusCode.OK);
    }

    [PostgresFact]
    public async Task LeavingAWorkspace_DeletesTheKeysForIt()
    {
        await using var factory = ApiKeyTests.OidcFactory();
        var token = await ApiKeyTests.MakeKeyAsync(
            factory.SignedIn("user|alice", TestClaims.Team("owner")), ["read"], null, "lab");
        (await ApiKeyTests.KeyClient(factory, token).GetAsync("/api/workspaces")).StatusCode.Should().Be(HttpStatusCode.OK);

        // Her next sign-in no longer lists the team.
        (await factory.SignedInLater("user|alice").GetAsync("/api/workspaces")).EnsureSuccessStatusCode();

        (await ApiKeyTests.KeyClient(factory, token).GetAsync("/api/workspaces")).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
    }

    [PostgresFact]
    public async Task McpBodies_AreCappedAt8MiB_WithOrWithoutALength()
    {
        await using var factory = McpEndpointTests.McpFactory();
        var client = factory.CreateClient();
        var big = """{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"check_simulation","arguments":{"code":"x = '""" +
                  new string('a', 9 * 1024 * 1024) + """'"}}}""";

        async Task<HttpStatusCode> PostAsync(bool chunked)
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, "/mcp");
            request.Headers.Accept.ParseAdd("application/json, text/event-stream");
            request.Content = chunked
                ? new StreamContent(new UnseekableStream(Encoding.UTF8.GetBytes(big)))
                : new StringContent(big, Encoding.UTF8);
            request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
            using var response = await client.SendAsync(request);
            return response.StatusCode;
        }

        (await PostAsync(chunked: false)).Should().Be(HttpStatusCode.RequestEntityTooLarge);
        (await PostAsync(chunked: true)).Should().Be(HttpStatusCode.RequestEntityTooLarge);
        var concurrent = await Task.WhenAll(Enumerable.Range(0, 12).Select(i => PostAsync(chunked: i % 2 == 0)));
        concurrent.Should().AllSatisfy(status => status.Should().Be(HttpStatusCode.RequestEntityTooLarge));

        // A call just under the cap still answers, as a tool error for code over 256 KiB.
        var tooLarge = await (await McpRpc.WithKeyAsync(client)).ErrorAsync("check_simulation", new { code = new string('#', 600_000) });
        tooLarge["code"]!.GetValue<string>().Should().Be("too-large");
        (await (await McpRpc.WithKeyAsync(client)).ResultAsync("tools/list"))["tools"]!.AsArray().Should().HaveCount(McpRpc.Contract.Value.Tools.Count);
    }

    [PostgresFact]
    public async Task AgentsRequests_AreLimitedPerAddress_BeforeTheirCredentialsAreChecked()
    {
        await using var factory = ApiKeyTests.OidcFactory(settings: new() { ["RateLimits:Address"] = "3" });
        var forged = ApiKeyTests.KeyClient(factory, "chx_" + new string('Z', 43));

        var statuses = new List<HttpStatusCode>();
        for (var i = 0; i < 5; i++)
            statuses.Add((await forged.GetAsync("/api/workspaces")).StatusCode);

        statuses.Should().Equal(HttpStatusCode.Unauthorized, HttpStatusCode.Unauthorized, HttpStatusCode.Unauthorized,
            HttpStatusCode.TooManyRequests, HttpStatusCode.TooManyRequests);
        var limited = await (await McpRpc.WithKeyAsync(factory.CreateClient())).PostAsync(new JsonObject { ["jsonrpc"] = "2.0", ["id"] = 1, ["method"] = "tools/list" });
        limited.StatusCode.Should().Be(HttpStatusCode.TooManyRequests, "/mcp shares the address's budget");
        limited.Headers.RetryAfter.Should().NotBeNull();
        (await factory.CreateClient().GetAsync("/api/config")).StatusCode.Should().Be(HttpStatusCode.OK, "the web app's requests aren't counted");
    }

    [PostgresFact]
    public async Task SaveSimulation_WontStartAVersionOfAPublicSimulation()
    {
        await using var factory = McpEndpointTests.McpFactory();
        var client = factory.CreateClient();
        var mcp = await McpRpc.WithKeyAsync(client);
        var gallery = await client.CreateSimulationIdAsync(McpTools.Source, isPublic: true);
        var draft = (await mcp.StructuredAsync("save_simulation", new { code = McpTools.Source, name = "Private" }))["simulation_id"]!.GetValue<string>();

        var refused = await mcp.ErrorAsync("save_simulation", new { code = McpTools.Source, name = "Sim", simulation_id = gallery.ToString(), new_version = true });
        var updated = await mcp.StructuredAsync("save_simulation", new { code = McpTools.Source + "\n# edit\n", name = "Sim", simulation_id = gallery.ToString() });
        var versioned = await mcp.StructuredAsync("save_simulation", new { code = McpTools.Source, name = "Private", simulation_id = draft, new_version = true });

        refused["code"]!.GetValue<string>().Should().Be("forbidden");
        refused["message"]!.GetValue<string>().Should().Contain("publishing stays in the web app");
        (await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{gallery}")).GetProperty("versions").GetArrayLength().Should().Be(1);
        updated["version"]!.GetValue<int>().Should().Be(1);
        versioned["version"]!.GetValue<int>().Should().Be(2);
    }

    [PostgresFact]
    public async Task RunResultMetrics_AreBounded_AndAnEndedRunsAreRead_Once()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(runner: runner, storage: storage);
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());

        async Task<string> EndedRunAsync(string? names, int channels = 64)
        {
            var id = Guid.Parse((await mcp.StructuredAsync("run_simulation", new { code = McpTools.Source, kind = "batch", wait_seconds = 0 }))["run_id"]!.GetValue<string>());
            McpTools.PutRecording(storage, id);
            var prefix = $"s3://chaox/runs/{id}/";
            var csv = new StringBuilder("step,t,name,value\n");
            for (var m = 0; m < channels; m++)
                csv.Append("0,0,m").Append(m).Append(",1\n");
            storage.Objects[prefix + "metrics.csv"] = (Encoding.UTF8.GetBytes(csv.ToString()), "text/csv");
            var manifest = JsonNode.Parse(storage.Objects[prefix + "run.json"].Bytes)!.AsObject();
            var metrics = new JsonObject { ["file"] = "metrics.csv", ["rows"] = channels };
            if (names is not null)
                metrics["names"] = new JsonArray(names);
            manifest["metrics"] = metrics;
            storage.Objects[prefix + "run.json"] = (Encoding.UTF8.GetBytes(manifest.ToJsonString()), "application/json");
            (await Callbacks.PostAsync(factory.CreateClient(), id, new { runId = id, status = "completed", stepsCompleted = 1, outputUri = $"s3://chaox/runs/{id}" }))
                .EnsureSuccessStatusCode();
            return id.ToString();
        }

        var unnamed = await EndedRunAsync(null);
        var named = await EndedRunAsync("m5");
        var tooMany = await EndedRunAsync(null, channels: 65);

        (await mcp.StructuredAsync("get_run", new { run_id = unnamed }))["metrics"]!.AsObject().Should().HaveCount(64);
        (await mcp.StructuredAsync("get_run", new { run_id = tooMany }))["metrics"]!.AsObject()
            .Should().BeEmpty("a run has at most 64 channels: a recording with more can't be verified");
        var only = (await mcp.StructuredAsync("get_run", new { run_id = named }))["metrics"]!.AsObject();
        only.Select(m => m.Key).Should().Equal("m5");

        storage.Objects.TryRemove($"s3://chaox/runs/{named}/metrics.csv", out _);
        (await mcp.StructuredAsync("get_run", new { run_id = named }))["metrics"]!.AsObject().Select(m => m.Key)
            .Should().Equal(["m5"], "an ended run's recording was read once and kept");
    }

    [PostgresFact]
    public async Task GetRunData_CountsAgainstTheRunsLimit()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = McpEndpointTests.McpFactory(runner: runner, storage: storage);
        McpTools.CompleteRuns(factory, runner, storage);
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());
        var run = (await mcp.StructuredAsync("run_simulation", new { code = McpTools.Source }))["run_id"]!.GetValue<string>();

        await McpEndpointTests.UseUpRunningToolsAsync(mcp);
        var limited = await mcp.ErrorAsync("get_run_data", new { run_id = run, what = "logs" });

        limited["code"]!.GetValue<string>().Should().Be("unavailable");
        await mcp.StructuredAsync("get_run", new { run_id = run });
    }

    /// <summary>A body with no known length, so it is sent chunked.</summary>
    private sealed class UnseekableStream(byte[] bytes) : MemoryStream(bytes)
    {
        public override bool CanSeek => false;
    }
}
