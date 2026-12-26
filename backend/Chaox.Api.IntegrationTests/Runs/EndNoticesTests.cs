using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.IntegrationTests.Sweeps;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Runs.EndNotices;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Runs;

/// <summary>The email when a run or a sweep ends: for members who ask, once, and only while they can still see it.</summary>
public class EndNoticesTests : IAsyncLifetime
{
    private const string Mia = "user|mia";

    private readonly FakeCloudRunner _runner = new();
    private readonly InMemoryObjectStorage _storage = new();
    private ChaoxApiFactory _factory = null!;
    private HttpClient _mia = null!;
    private Guid _simulation;

    public async Task InitializeAsync()
    {
        _factory = ApiKeyTests.OidcFactory(_runner, storage: _storage);
        _mia = _factory.SignedIn(Mia, TestClaims.Team("member"));
        var created = await _mia.PostAsJsonAsync("/api/workspaces/lab/simulations", new { name = "Tides", isPublic = true });
        _simulation = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
    }

    public async Task DisposeAsync() => await _factory.DisposeAsync();

    [PostgresFact]
    public async Task EveryoneWhoAsked_GetsOneEmail_WhenTheRunEnds()
    {
        var viewer = _factory.SignedIn("user|vic", TestClaims.Team("viewer"));
        var run = await RunsApiTests.StartBatchAsync(_mia, _simulation);
        (await _mia.PatchAsJsonAsync($"/api/runs/{run}", new { name = "Baseline" })).EnsureSuccessStatusCode();
        await AskAsync(_mia, $"runs/{run}");
        await AskAsync(_mia, $"runs/{run}");
        await AskAsync(viewer, $"runs/{run}");
        (await WantedAsync(_mia)).Should().Equal(run);
        await SendAsync();
        Emails.Should().BeEmpty("the run is still going");

        await EndAsync(run, "failed");
        await SendAsync();
        await SendAsync();

        Emails.Select(e => (string)e["accountSub"]!).Should().BeEquivalentTo(Mia, "user|vic");
        var email = Emails.First(e => (string)e["accountSub"]! == Mia);
        ((string)email["kind"]!).Should().Be("activity");
        ((string)email["subject"]!).Should().Be("Batch run failed: “Baseline” · Tides");
        ((string)email["intro"]!).Should().Be("ZeroDivisionError: division by zero\n\nIt’s in the workspace Lab.");
        ((string)email["action"]!["url"]!).Should().Be($"{ChaoxApiFactory.PublicUrl}/simulations/{_simulation}?run={run}");
        (await WantedAsync(_mia)).Should().BeEmpty();
        (await _mia.PutAsync($"/api/runs/{run}/end-notice", null)).StatusCode.Should().Be(HttpStatusCode.Conflict, "it has ended");
    }

    [PostgresFact]
    public async Task ASweepsEmail_ComesOnceAllItsRunsAreIn()
    {
        SweepTestSupport.CompleteRuns(_factory, _runner, _storage, (values, _) => values.GetProperty("n").GetInt32() == 2 ? "failed" : "completed");
        var sweep = (await (await _mia.PostAsJsonAsync($"/api/simulations/{_simulation}/sweeps", new { axes = new { n = new[] { 1, 2, 3 } } }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        await AskAsync(_mia, $"sweeps/{sweep}");
        (await WantedAsync(_mia, "sweepIds")).Should().Equal(sweep);

        await SweepTestSupport.DriveAsync(_factory, _mia, sweep);
        await SendAsync();

        var email = Emails.Should().ContainSingle().Subject;
        ((string)email["subject"]!).Should().Be("Sweep completed: Tides");
        ((string)email["intro"]!).Should().StartWith("3 of 3 runs, 1 without a result.");
        ((string)email["action"]!["url"]!).Should().Be($"{ChaoxApiFactory.PublicUrl}/simulations/{_simulation}?sweep={sweep}");
    }

    [PostgresFact]
    public async Task ARunWithoutASimulation_OpensOnTheWorkspacesPageOfAgentRuns()
    {
        var run = (await (await _mia.PostAsJsonAsync("/api/workspaces/lab/runs", new { source = "def setup(sim):\n    pass\n", kind = "batch" }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        await AskAsync(_mia, $"runs/{run}");

        await EndAsync(run, "completed");
        await SendAsync();

        var email = Emails.Should().ContainSingle().Subject;
        ((string)email["subject"]!).Should().Be("Batch run completed");
        ((string)email["action"]!["url"]!).Should().Be($"{ChaoxApiFactory.PublicUrl}/w/lab/agent-runs?run={run}");
    }

    [PostgresTheory]
    [InlineData("changed their mind")]
    [InlineData("canceled it")]
    [InlineData("left the Team")]
    [InlineData("deleted the simulation")]
    [InlineData("turned emails off in Accounts")]
    public async Task ThereIsNoEmail_ForSomeoneWho(string did)
    {
        var run = await RunsApiTests.StartBatchAsync(_mia, _simulation);
        await AskAsync(_mia, $"runs/{run}");
        switch (did)
        {
            case "changed their mind":
                (await _mia.DeleteAsync($"/api/runs/{run}/end-notice")).StatusCode.Should().Be(HttpStatusCode.NoContent);
                break;
            case "canceled it":
                (await _mia.PostAsync($"/api/runs/{run}/cancel", null)).EnsureSuccessStatusCode();
                break;
            case "left the Team":
                _factory.Accounts.Remember(Mia, TestClaims.Workspaces(Mia));
                break;
            case "deleted the simulation":
                (await _mia.DeleteAsync($"/api/simulations/{_simulation}")).EnsureSuccessStatusCode();
                break;
            default:
                _factory.Accounts.WithoutEmails.Add(Mia);
                break;
        }

        await EndAsync(run, "completed");
        await SendAsync();

        Emails.Should().BeEmpty();
        (await WantedAsync(_mia)).Should().BeEmpty("nothing is left to send");
    }

    [PostgresFact]
    public async Task WhileAccountsIsAway_TheEmailWaits()
    {
        var run = await RunsApiTests.StartBatchAsync(_mia, _simulation);
        await AskAsync(_mia, $"runs/{run}");
        await EndAsync(run, "completed");

        _factory.Accounts.Unavailable = true;
        await SendAsync();
        _factory.Accounts.Unavailable = false;
        Emails.Should().BeEmpty();
        await SendAsync();

        Emails.Should().ContainSingle();
    }

    [PostgresFact]
    public async Task OnlyMembersMayAsk()
    {
        (await _mia.PostAsync($"/api/simulations/{_simulation}/versions", null)).EnsureSuccessStatusCode();
        var run = await RunsApiTests.StartBatchAsync(_mia, _simulation);
        var link = (await (await _mia.PostAsJsonAsync($"/api/simulations/{_simulation}/links", new { runId = run }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("url").GetString()!;
        var eve = _factory.SignedIn("user|eve");
        eve.DefaultRequestHeaders.Add("X-Chaox-Link", link[(link.IndexOf('#') + 1)..]);
        (await eve.GetAsync($"/api/runs/{run}")).EnsureSuccessStatusCode();

        (await eve.PutAsync($"/api/runs/{run}/end-notice", null)).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await _factory.Anonymous().PutAsync($"/api/runs/{run}/end-notice", null)).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
    }

    private ICollection<JsonObject> Emails => _factory.Accounts.Emails.Values;

    private static async Task AskAsync(HttpClient client, string item) =>
        (await client.PutAsync($"/api/{item}/end-notice", null)).StatusCode.Should().Be(HttpStatusCode.NoContent);

    private static async Task<Guid[]> WantedAsync(HttpClient client, string kind = "runIds") =>
        [.. (await client.GetFromJsonAsync<JsonElement>("/api/end-notices")).GetProperty(kind).EnumerateArray().Select(id => id.GetGuid())];

    /// <summary>One pass of the background service.</summary>
    private async Task SendAsync()
    {
        await using var scope = _factory.Services.CreateAsyncScope();
        await scope.ServiceProvider.GetRequiredService<EndNoticeSender>().SendDueAsync(default);
    }

    private Task EndAsync(Guid run, string status) => Callbacks.PostAsync(_factory.CreateClient(), run, new
    {
        runId = run, status, stepsCompleted = 10, durationSeconds = 1.5, cpuMillicores = 1000,
        error = status == "failed" ? new { phase = "step", message = "ZeroDivisionError: division by zero", line = 3 } : null
    });
}
