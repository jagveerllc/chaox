using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Domain.Runs;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Simulations;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Runs;

/// <summary>
/// Naming a run (<c>PATCH /api/runs/{id}</c>: name and note, who may) and the run lists' filters (status, kind, origin and
/// a search of names and notes), in memory and on PostgreSQL (<c>CHAOX_TEST_POSTGRES</c>), where they run in SQL.
/// </summary>
public class RunNamesAndFiltersTests
{
    [PostgresFact]
    public async Task NamingARun_TrimsAndKeeps_AndAnOmittedFieldStaysAsItIs()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var run = await RunsApiTests.StartBatchAsync(client, simulation);

        var named = await PatchAsync(client, run, new { name = "  Baseline, 30 agents ", note = "First try.\nCompare with 60." });
        named.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await named.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("name").GetString().Should().Be("Baseline, 30 agents");
        body.GetProperty("note").GetString().Should().Be("First try.\nCompare with 60.");
        body.GetProperty("status").GetString().Should().Be("queued", "a run can be named while it runs");

        var read = await client.GetFromJsonAsync<JsonElement>($"/api/runs/{run}");
        read.GetProperty("name").GetString().Should().Be("Baseline, 30 agents");
        var listed = (await client.GetItemsAsync($"/api/simulations/{simulation}/runs")).EnumerateArray().Single();
        listed.GetProperty("note").GetString().Should().Be("First try.\nCompare with 60.");

        // Only the note: the name stays. An empty body changes nothing.
        (await (await PatchAsync(client, run, new { note = (string?)null })).Content.ReadFromJsonAsync<JsonElement>())
            .GetProperty("name").GetString().Should().Be("Baseline, 30 agents");
        var unchanged = await (await PatchAsync(client, run, new { })).Content.ReadFromJsonAsync<JsonElement>();
        unchanged.GetProperty("name").GetString().Should().Be("Baseline, 30 agents");
        unchanged.GetProperty("note").ValueKind.Should().Be(JsonValueKind.Null);
        // An empty (or blank) name removes it.
        (await (await PatchAsync(client, run, new { name = "   " })).Content.ReadFromJsonAsync<JsonElement>())
            .GetProperty("name").ValueKind.Should().Be(JsonValueKind.Null);

        // The longest name and note fit; trimming counts.
        var longest = await PatchAsync(client, run, new { name = " " + new string('n', Run.MaxNameLength) + " ", note = new string('x', Run.MaxNoteLength) });
        longest.StatusCode.Should().Be(HttpStatusCode.OK);
    }

    [PostgresTheory]
    [InlineData("""{"name":"Line one\nline two"}""", "name")]
    [InlineData("""{"note":"bell\u0007"}""", "note")]
    [InlineData("""{"name":12}""", "name")]
    [InlineData("""{"note":{"text":"x"}}""", "note")]
    [InlineData("""{"status":"completed"}""", "status")]
    public async Task BadNamesAndNotes_Are400_NamingTheField(string json, string field)
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());

        var response = await client.PatchAsync($"/api/runs/{run}", new StringContent(json, Encoding.UTF8, "application/json"));

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await response.Content.ReadAsStringAsync()).Should().Contain($"\"{field}\":[");
    }

    [PostgresTheory]
    [InlineData("""["name"]""")]
    [InlineData("""not json""")]
    public async Task BodiesThatArentAnObject_Are400(string json)
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());

        var response = await client.PatchAsync($"/api/runs/{run}", new StringContent(json, Encoding.UTF8, "application/json"));

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await response.Content.ReadAsStringAsync()).Should().Contain("\"code\":\"invalid-request\"");
    }

    [PostgresFact]
    public async Task NamesAndNotesPastTheirLength_Are400()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var run = await RunsApiTests.StartBatchAsync(client, await client.CreateSimulationIdAsync());

        (await PatchAsync(client, run, new { name = new string('n', Run.MaxNameLength + 1) })).StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await PatchAsync(client, run, new { note = new string('x', Run.MaxNoteLength + 1) })).StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await client.GetFromJsonAsync<JsonElement>($"/api/runs/{run}")).GetProperty("name").ValueKind.Should().Be(JsonValueKind.Null);
        (await PatchAsync(client, Guid.NewGuid(), new { name = "x" })).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [PostgresFact]
    public async Task OnlyEditorsOfTheWorkspace_NameRuns()
    {
        await using var factory = new ChaoxApiFactory(
            new Dictionary<string, string?>
            {
                ["CloudRunner:BaseUrl"] = "http://cloudrunner.test",
                ["Storage:Provider"] = "s3",
                ["Storage:Bucket"] = "chaox",
                ["Storage:S3:Endpoint"] = "http://127.0.0.1:1"
            },
            services =>
            {
                RunsApiTests.Replace(services, new FakeCloudRunner(), new InMemoryObjectStorage());
            });
        var alice = factory.SignedIn("user|alice", TestClaims.Team("owner"));
        var vera = factory.SignedIn("user|vera", TestClaims.Team("viewer"));
        var bob = factory.SignedIn("user|bob");
        var anonymous = factory.Anonymous();
        const string slug = "lab";
        var simulation = (await (await alice.PostAsJsonAsync($"/api/workspaces/{slug}/simulations", new { name = "Open", isPublic = true }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        // Publishing later must not make a workspace run or its name searchable outside the team.
        var draft = await RunsApiTests.StartBatchAsync(alice, simulation);
        (await PatchAsync(alice, draft, new { name = "Internal" })).EnsureSuccessStatusCode();
        (await alice.PostAsync($"/api/simulations/{simulation}/versions", null)).EnsureSuccessStatusCode();
        var memberView = await vera.GetFromJsonAsync<JsonElement>($"/api/runs/{draft}");
        memberView.GetProperty("name").GetString().Should().Be("Internal");
        memberView.GetProperty("publicationVerified").GetBoolean().Should().BeFalse();
        (await PatchAsync(vera, draft, new { name = "Vera's" })).StatusCode.Should().Be(HttpStatusCode.Forbidden);

        // An explicit server run of the public release is readable outside the team, but only editors may name it.
        var submitted = await alice.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch", version = 1 });
        submitted.StatusCode.Should().Be(HttpStatusCode.Accepted);
        var release = await submitted.Content.ReadFromJsonAsync<JsonElement>();
        release.GetProperty("publicationVerified").GetBoolean().Should().BeTrue();
        var run = release.GetProperty("id").GetGuid();

        (await PatchAsync(alice, run, new { name = "Alice's" })).StatusCode.Should().Be(HttpStatusCode.OK);
        (await PatchAsync(vera, run, new { name = "Vera's" })).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await PatchAsync(bob, run, new { name = "Bob's" })).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await PatchAsync(anonymous, run, new { name = "Anyone's" })).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        foreach (var reader in new[] { bob, anonymous })
        {
            (await reader.GetFromJsonAsync<JsonElement>($"/api/runs/{run}")).GetProperty("name").GetString().Should().Be("Alice's");
            (await reader.GetAsync($"/api/runs/{draft}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
            (await reader.GetIdsAsync($"/api/simulations/{simulation}/runs?q=internal")).Should().BeEmpty();
        }
    }

    /// <summary>
    /// Runs of every kind, origin and end (and one of a sweep), named and noted, then each filter alone and together, on
    /// a simulation's list and its workspace's.
    /// </summary>
    [PostgresFact]
    public async Task TheListsFilters_KeepWhatTheyAskFor()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var slug = await client.PersonalSlugAsync();
        var first = await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch" }))
            .Content.ReadFromJsonAsync<JsonElement>();
        var workspace = first.GetProperty("workspaceId").GetGuid();
        var user = first.GetProperty("createdByUserId").GetGuid();
        var queued = first.GetProperty("id").GetGuid();
        var sha = new string('a', Run.CodeSha256Length);

        // Each a few milliseconds after the last, so their creation times (the lists' order) differ.
        Run Server(RunKind kind, RunOrigin origin, RunStatus? end, string? name = null, string? note = null)
        {
            Thread.Sleep(5);
            var run = new Run(workspace, user, simulation, null, kind, origin, sha, "{}", 1, null, null, null, 1000, 1024, 60, null);
            if (end is { } status)
            {
                run.MarkRunning();
                if (status != RunStatus.Running)
                    run.End(new RunEndReport(status, StepsCompleted: 1));
            }
            run.Describe(name, note);
            return run;
        }

        var baseline = Server(RunKind.Batch, RunOrigin.Web, RunStatus.Completed, "Baseline");
        var diverged = Server(RunKind.Quick, RunOrigin.Web, RunStatus.Failed, note: "Diverges at step 40");
        Thread.Sleep(5);
        var browser = Run.Uploaded(workspace, user, simulation, null, sha, "{}", 2,
            new RunUploadReport(RunStatus.Completed, 10, 10, 0.1, 1, null, 1, null, null, "0.4.0"), "s3://chaox/runs/x", null);
        browser.Describe("50% infected", null);
        var agent = Server(RunKind.Batch, RunOrigin.Mcp, RunStatus.Running, "baseline_2");
        var assistant = Server(RunKind.Quick, RunOrigin.Ai, RunStatus.Error);
        var sweepId = Guid.NewGuid();
        var point = Server(RunKind.Batch, RunOrigin.Web, RunStatus.Completed, "Baseline sweep point");
        point.BelongToSweep(sweepId, 0);
        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<ChaoxDbContext>();
            db.Runs.AddRange(baseline, diverged, browser, agent, assistant, point);
            await db.SaveChangesAsync();
        }

        Task<Guid[]> ListAsync(string query, string? list = null) =>
            client.GetIdsAsync($"{list ?? $"/api/simulations/{simulation}/runs"}?{query}");

        (await ListAsync("")).Should().Equal(assistant.Id, agent.Id, browser.Id, diverged.Id, baseline.Id, queued);
        (await ListAsync("status=completed")).Should().Equal(browser.Id, baseline.Id);
        (await ListAsync("status=queued,running")).Should().Equal(agent.Id, queued);
        (await ListAsync("status=failed&status=error")).Should().Equal(assistant.Id, diverged.Id);
        (await ListAsync("kind=browser")).Should().Equal(browser.Id);
        (await ListAsync("kind=quick,batch&origin=web")).Should().Equal(diverged.Id, baseline.Id, queued);
        (await ListAsync("origin=mcp")).Should().Equal(agent.Id);
        (await ListAsync("origin=AI")).Should().Equal(assistant.Id);
        // The search: names and notes, case ignored, % and _ as themselves.
        (await ListAsync("q=baseline")).Should().Equal(agent.Id, baseline.Id);
        (await ListAsync("q=BASELINE_")).Should().Equal(agent.Id);
        (await ListAsync("q=%25")).Should().Equal(browser.Id);
        (await ListAsync("q=diverges")).Should().Equal(diverged.Id);
        (await ListAsync("q=%20%20")).Should().Equal(assistant.Id, agent.Id, browser.Id, diverged.Id, baseline.Id, queued);
        (await ListAsync("q=nothing")).Should().BeEmpty();
        // Together, and before paging.
        (await ListAsync("status=completed&q=baseline")).Should().Equal(baseline.Id);
        (await client.GetIdsOneByOneAsync($"/api/simulations/{simulation}/runs?status=completed")).Should().Equal(browser.Id, baseline.Id);
        // A sweep's runs only with it.
        (await ListAsync($"sweep={sweepId}&q=baseline")).Should().Equal(point.Id);
        (await ListAsync($"sweep={sweepId}&status=failed")).Should().BeEmpty();
        // The workspace's list takes the same filters.
        var workspaceRuns = $"/api/workspaces/{slug}/runs";
        (await ListAsync("origin=mcp", workspaceRuns)).Should().Equal(agent.Id);
        (await ListAsync("status=completed&q=infected", workspaceRuns)).Should().Equal(browser.Id);

        foreach (var (query, field) in new[]
                 {
                     ("status=done", "status"), ("kind=cloud", "kind"), ("origin=api", "origin"),
                     ($"q={new string('q', RunListFilter.MaxSearchLength + 1)}", "q"),
                     ("status=" + string.Join(",", Enumerable.Repeat("queued", 8)), "status")
                 })
        {
            var refused = await client.GetAsync($"/api/simulations/{simulation}/runs?{query}");
            refused.StatusCode.Should().Be(HttpStatusCode.BadRequest, query);
            (await refused.Content.ReadAsStringAsync()).Should().Contain($"\"{field}", query);
            (await client.GetAsync($"{workspaceRuns}?{query}")).StatusCode.Should().Be(HttpStatusCode.BadRequest, query);
        }
    }

    private static Task<HttpResponseMessage> PatchAsync(HttpClient client, Guid run, object body) =>
        client.PatchAsJsonAsync($"/api/runs/{run}", body);
}
