using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Database;
using Chaox.Api.IntegrationTests.Mcp;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.Sweeps;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Storage;
using FluentAssertions;
using Jagveer.Platform.Contracts.Accounts;
using Jagveer.Platform.Runtime.Accounts;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Gallery;

/// <summary>
/// Who sees a public simulation depends on its maker (docs/workspaces.md, "Handles and profiles"): one that a moderator hid, or
/// with a block either way, takes everything with them that shows, runs or describes it.
/// </summary>
public class MakersTests
{
    private const string Site = "https://chaox.example.com";

    private static readonly string[] Reasons = ["maker hidden", "simulation hidden", "blocked the viewer", "blocked by the viewer"];

    public static TheoryData<string> EachReason => [.. Reasons];

    [PostgresTheory, MemberData(nameof(EachReason))]
    public async Task WhoDoesntSeeTheMaker_FindsNothingOfTheirSimulation(string reason)
    {
        var (runner, storage) = (new FakeCloudRunner(), new InMemoryObjectStorage());
        await using var factory = RunsApiTests.Factory(runner, new() { ["App:PublicUrl"] = Site }, storage);
        SweepTestSupport.CompleteRuns(factory, runner, storage);
        var (ada, bob, visitor) = (factory.SignedIn("user|ada"), factory.SignedIn("user|bob"), factory.Anonymous());
        var simulation = await GalleryApiTests.PublishedAsync(ada, McpTools.Source, dataFile: "arrivals.csv");
        (await GalleryApiTests.PutThumbnailAsync(ada, simulation, TestPng.Create(16, 10))).EnsureSuccessStatusCode();
        var version = (await ada.GetFromJsonAsync<JsonElement>($"/api/simulations/{simulation}")).GetProperty("versions")[0].GetProperty("id").GetGuid();
        var run = await PublishedRunAsync(ada, simulation);
        var fork = (await (await bob.PostAsync($"/api/simulations/{simulation}/fork", null)).Content.ReadFromJsonAsync<JsonElement>())
            .GetProperty("id").GetGuid();
        var assistant = await McpRpc.WithKeyAsync(bob);

        string[] addresses =
        [
            $"/api/simulations/{simulation}", $"/api/simulations/{simulation}/versions/{version}", $"/api/simulations/{simulation}/thumbnail",
            $"/api/simulations/{simulation}/data", $"/api/simulations/{simulation}/data/arrivals.csv", $"/api/simulations/{simulation}/runs",
            $"/api/runs/{run}", $"/api/runs/{run}/files/run.json"
        ];
        string[] previews = [$"/api/pages/simulations/{simulation}", $"/api/oembed?url={Site}/simulations/{simulation}"];

        async Task ShouldSeeAsync(HttpClient reader, bool sees, IEnumerable<string> what)
        {
            foreach (var address in what)
                (await reader.GetAsync(address)).StatusCode.Should().Be(sees ? HttpStatusCode.OK : HttpStatusCode.NotFound, $"{address} ({reason})");
            (await reader.GetIdsAsync("/api/simulations")).Contains(simulation).Should().Be(sees);
        }

        await ShouldSeeAsync(bob, true, [.. addresses, .. previews]);
        await ShouldSeeAsync(visitor, true, [.. addresses, .. previews]);
        (await assistant.CallAsync("get_simulation", new { simulation_id = simulation.ToString() }))["isError"].Should().BeNull();

        await (reason switch
        {
            "maker hidden" => factory.HideAsync("ada"),
            "simulation hidden" => factory.DecideAsync("simulation", simulation, hidden: true),
            "blocked the viewer" => factory.BlockAsync("ada", "bob"),
            _ => factory.BlockAsync("bob", "ada")
        });

        // The maker keeps everything, and a block is between two people only.
        var forEveryone = reason.EndsWith("hidden", StringComparison.Ordinal);
        foreach (var address in addresses)
            (await ada.GetAsync(address)).StatusCode.Should().Be(HttpStatusCode.OK, $"{address} is the maker's own");
        await ShouldSeeAsync(visitor, !forEveryone, [.. addresses, .. previews]);

        await ShouldSeeAsync(bob, false, addresses);
        (await bob.PostAsync($"/api/simulations/{simulation}/fork", null)).StatusCode.Should().Be(HttpStatusCode.NotFound);
        var copy = await bob.GetFromJsonAsync<JsonElement>($"/api/simulations/{fork}");
        copy.GetProperty("forkedFrom").ValueKind.Should().Be(JsonValueKind.Null);
        (await assistant.ErrorAsync("get_simulation", new { simulation_id = simulation.ToString() }))["code"]!.GetValue<string>().Should().Be("not-found");
        (await assistant.ErrorAsync("get_run", new { run_id = run.ToString() }))["code"]!.GetValue<string>().Should().Be("not-found");
        (await assistant.StructuredAsync("list_simulations", new { scope = "public" }))["simulations"]!.AsArray()
            .Select(s => s!["id"]!.GetValue<string>()).Should().NotContain(simulation.ToString());

        var own = await ada.GetFromJsonAsync<JsonElement>($"/api/simulations/{simulation}");
        own.GetProperty("hidden").GetBoolean().Should().Be(reason == "simulation hidden", "its page says so to the maker");
        own.GetProperty("author").GetProperty("handle").GetString().Should().Be("ada");
    }

    [PostgresFact]
    public async Task AReport_CopiesWhatThePersonSees()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), new() { ["App:PublicUrl"] = Site });
        var ada = factory.SignedIn("user|ada");
        var bob = factory.SignedIn("user|bob");
        var simulation = await GalleryApiTests.NamedAsync(ada, "Birds", "They flock.");
        (await GalleryApiTests.PutThumbnailAsync(ada, simulation, TestPng.Create(16, 10))).EnsureSuccessStatusCode();
        (await ada.PutAsJsonAsync($"/api/simulations/{simulation}/current", new { sourceCode = "secret = 'not published'" })).EnsureSuccessStatusCode();
        var secret = await ada.CreateSimulationIdAsync("secret = 1");
        Task<HttpResponseMessage> ReportAsync(HttpClient reporter, Guid id) =>
            reporter.PostAsJsonAsync("/api/reports", new { kind = "simulation", id, category = "spam" });

        (await ReportAsync(factory.Anonymous(), simulation)).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        (await ReportAsync(bob, secret)).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await ReportAsync(bob, simulation)).StatusCode.Should().Be(HttpStatusCode.NoContent);

        var report = factory.Accounts.Reports.Should().ContainSingle().Subject;
        report["reporter"]!.GetValue<string>().Should().Be("user|bob");
        var item = report["item"]!;
        item["url"]!.GetValue<string>().Should().Be($"{Site}/simulations/{simulation}");
        item["author"]!["workspaceId"]!.GetValue<string>().Should().Be("ws_ada");
        item["title"]!.GetValue<string>().Should().Be("Birds");
        item["text"]!.GetValue<string>().Should().Be("They flock.\n\nimport math\n");
        item["images"]!.AsArray().Should().ContainSingle();
        item["context"].Should().BeNull();
    }

    [PostgresFact]
    public async Task AReportFromASecretLinkToARun_CopiesNothingThatTheLinkDoesntShow()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var ada = factory.SignedIn("user|ada");
        var bob = factory.SignedIn("user|bob");
        var simulation = await ada.CreateSimulationIdAsync("draft = 'not for the link'");
        var other = await ada.CreateSimulationIdAsync("other = 1");
        var created = await ada.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch" });
        created.EnsureSuccessStatusCode();
        var run = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        var link = await (await ada.PostAsJsonAsync($"/api/simulations/{simulation}/links", new { runId = run })).Content.ReadFromJsonAsync<JsonElement>();
        bob.DefaultRequestHeaders.Add("X-Chaox-Link", new Uri(link.GetProperty("url").GetString()!).Fragment[1..]);
        async Task<HttpStatusCode> ReportAsync(Guid id) =>
            (await bob.PostAsJsonAsync("/api/reports", new { kind = "simulation", id, category = "spam" })).StatusCode;

        (await ReportAsync(other)).Should().Be(HttpStatusCode.NotFound);
        (await ReportAsync(simulation)).Should().Be(HttpStatusCode.NoContent);

        var item = factory.Accounts.Reports.Should().ContainSingle().Subject["item"]!;
        item["context"]!.GetValue<string>().Should().Contain("run").And.NotContain(run.ToString());
        item.ToJsonString().Should().NotContain("not for the link");
    }

    [PostgresFact]
    public async Task ASimulationIsBackOnceAModeratorShowsItAgain()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var simulation = await GalleryApiTests.PublishedAsync(factory.SignedIn("user|ada"), McpTools.Source);
        var visitor = factory.Anonymous();

        await factory.DecideAsync("simulation", simulation, hidden: true);
        (await visitor.GetIdsAsync("/api/simulations")).Should().BeEmpty();
        (await visitor.GetAsync("/api/profiles/ada")).StatusCode.Should().Be(HttpStatusCode.NotFound, "nothing else of hers is public");

        await factory.DecideAsync("simulation", simulation, hidden: false);
        (await visitor.GetIdsAsync("/api/simulations")).Should().Equal(simulation);
    }

    [PostgresFact]
    public async Task ASecretLink_StopsWithItsSimulationOrMaker_AndABlockDoesntMatter()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var ada = factory.SignedIn("user|ada");
        var bob = factory.SignedIn("user|bob");
        var simulation = await ada.CreateSimulationIdAsync("draft = 1");
        var link = await (await ada.PostAsJsonAsync($"/api/simulations/{simulation}/links", new { })).Content.ReadFromJsonAsync<JsonElement>();
        bob.DefaultRequestHeaders.Add("X-Chaox-Link", new Uri(link.GetProperty("url").GetString()!).Fragment[1..]);
        async Task<HttpStatusCode> OpenAsync() => (await bob.GetAsync($"/api/simulations/{simulation}")).StatusCode;

        var opened = await bob.GetFromJsonAsync<JsonElement>($"/api/simulations/{simulation}");
        opened.GetProperty("author").GetProperty("name").GetString().Should().Be("@ada");
        opened.GetProperty("author").GetProperty("handle").ValueKind.Should().Be(JsonValueKind.Null, "she has no page here to link to");

        await factory.BlockAsync("ada", "bob");
        (await OpenAsync()).Should().Be(HttpStatusCode.OK, "whoever has the link opens it, signed in or not");

        await factory.HideAsync("ada");
        (await OpenAsync()).Should().Be(HttpStatusCode.NotFound);
        await factory.HideAsync("ada", hidden: false);
        (await OpenAsync()).Should().Be(HttpStatusCode.OK);

        await factory.DecideAsync("simulation", simulation, hidden: true);
        (await OpenAsync()).Should().Be(HttpStatusCode.NotFound);
    }

    [PostgresFact]
    public async Task WithoutAHandle_NothingBecomesPublic()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        factory.Accounts.WithoutHandle.Add(TestProfiles.IdOf("ada"));
        var ada = factory.SignedIn("user|ada");
        var simulation = await ada.CreateSimulationIdAsync(McpTools.Source);
        var url = $"/api/simulations/{simulation}";

        async Task RefusedAsync(HttpResponseMessage response)
        {
            response.StatusCode.Should().Be(HttpStatusCode.Conflict);
            (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().EndWith("handle-needed");
        }
        await RefusedAsync(await ada.PostAsync($"{url}/links", JsonContent.Create(new { })));
        await RefusedAsync(await ada.PostAsJsonAsync($"{url}/versions", new { isPublic = true }));
        (await ada.PostAsync($"{url}/versions", null)).EnsureSuccessStatusCode();
        await RefusedAsync(await ada.PutAsJsonAsync($"{url}/visibility", new { isPublic = true }));

        // They chose one a moment ago.
        factory.Accounts.WithoutHandle.Clear();
        (await ada.PutAsJsonAsync($"{url}/visibility", new { isPublic = true })).EnsureSuccessStatusCode();
        (await factory.Anonymous().GetIdsAsync("/api/simulations")).Should().Equal(simulation);
    }

    [PostgresFact]
    public async Task Following_ShowsTheWorkOfWhomTheCallerFollows()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var ada = factory.SignedIn("user|ada", TestClaims.Team("owner"));
        var bob = factory.SignedIn("user|bob");
        var hers = await GalleryApiTests.PublishedAsync(ada, McpTools.Source);
        await GalleryApiTests.PublishedAsync(factory.SignedIn("user|cleo"), McpTools.Source);

        (await bob.GetIdsAsync("/api/simulations?following=true")).Should().BeEmpty();
        await factory.FollowAsync("bob", "ada");
        (await bob.GetIdsAsync("/api/simulations?following=true")).Should().Equal(hers);
        (await factory.Anonymous().GetIdsAsync("/api/simulations?following=true")).Should().BeEmpty();
    }

    /// <summary>A finished run of the published version, which its page shows to everyone.</summary>
    private static async Task<Guid> PublishedRunAsync(HttpClient maker, Guid simulation)
    {
        var started = await maker.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch", version = 1 });
        started.StatusCode.Should().Be(HttpStatusCode.Accepted, await started.Content.ReadAsStringAsync());
        var run = (await started.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        for (var tries = 0; tries < 200; tries++)
        {
            if ((await maker.GetFromJsonAsync<JsonElement>($"/api/runs/{run}")).GetProperty("status").GetString() == "completed")
                return run;
            await Task.Delay(50);
        }
        throw new TimeoutException("The run didn't end");
    }
}
