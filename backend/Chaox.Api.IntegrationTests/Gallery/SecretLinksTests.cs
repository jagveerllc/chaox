using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.IntegrationTests.DataFiles;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.Sweeps;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Simulations;
using FluentAssertions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Gallery;

/// <summary>
/// Secret links: each opens one draft, run or sweep of a private simulation to anyone who has it, and nothing next to it.
/// </summary>
public class SecretLinksTests : IAsyncLifetime
{
    private const string Header = "X-Chaox-Link";
    private const string DraftCode = "# the draft that nobody has seen\n";
    private const string EarlierCode = "# what the runs ran\n";

    private readonly FakeCloudRunner _runner = new();
    private readonly InMemoryObjectStorage _storage = new();
    private ChaoxApiFactory _factory = null!;
    private HttpClient _ada = null!;
    private Guid _simulation, _earlier, _draft, _run, _otherRun, _sweep, _sweepRun, _otherSweep;

    /// <summary>A private simulation with a checkpoint, two runs and two sweeps of it, and a draft that was changed since.</summary>
    public async Task InitializeAsync()
    {
        _factory = ApiKeyTests.OidcFactory(_runner, storage: _storage);
        SweepTestSupport.CompleteRuns(_factory, _runner, _storage);
        _ada = _factory.SignedIn("user|ada");
        _simulation = await _ada.CreateSimulationIdAsync(EarlierCode);
        (await DataFilesApiTests.PutAsync(_ada, _simulation, "earlier.csv", "a,b\n1,2\n"u8.ToArray())).EnsureSuccessStatusCode();
        (_run, _otherRun) = (await RunsApiTests.StartBatchAsync(_ada, _simulation), await RunsApiTests.StartBatchAsync(_ada, _simulation));
        (_sweep, _otherSweep) = (await SweepAsync(), await SweepAsync());
        _sweepRun = (await _ada.GetItemsAsync($"/api/simulations/{_simulation}/runs?sweep={_sweep}"))[0].GetProperty("id").GetGuid();

        (await _ada.PostAsync($"/api/simulations/{_simulation}/versions", null)).EnsureSuccessStatusCode();
        (await _ada.PutAsJsonAsync($"/api/simulations/{_simulation}/current", new { sourceCode = DraftCode })).EnsureSuccessStatusCode();
        (await DataFilesApiTests.PutAsync(_ada, _simulation, "draft.csv", "c,d\n3,4\n"u8.ToArray())).EnsureSuccessStatusCode();
        var versions = (await _ada.GetFromJsonAsync<JsonElement>($"/api/simulations/{_simulation}")).GetProperty("versions");
        (_earlier, _draft) = (versions[0].GetProperty("id").GetGuid(), versions[1].GetProperty("id").GetGuid());
    }

    public async Task DisposeAsync() => await _factory.DisposeAsync();

    [PostgresTheory]
    [InlineData("draft")]
    [InlineData("run")]
    [InlineData("sweep")]
    public async Task ALink_OpensOneThingToAnyone_AndNothingNextToIt(string kind)
    {
        var links = await Task.WhenAll(Enumerable.Range(0, 3).Select(_ => CreateAsync(kind)));
        links.Select(item => item.GetProperty("id").GetGuid()).Distinct().Should().ContainSingle();
        var link = links[0];

        foreach (var visitor in new[] { _factory.Anonymous(), _factory.SignedIn("user|eve") })
        {
            (await OpenAsync(visitor)).Should().BeEmpty("nobody else can open anything without the link");
            Use(visitor, link);
            var open = await OpenAsync(visitor);

            open.Keys.Should().BeEquivalentTo(kind switch
            {
                "draft" =>
                [
                    "/api/shared", $"/api/simulations/{_simulation}", $"/api/simulations/{_simulation}/versions/{_draft}",
                    $"/api/simulations/{_simulation}/data", $"/api/simulations/{_simulation}/data/draft.csv",
                    $"/api/simulations/{_simulation}/data/earlier.csv", $"/api/simulations/{_simulation}/data/draft.csv?version=2",
                ],
                "run" => ["/api/shared", .. RunAddresses(_run)],
                _ => (string[])["/api/shared", $"/api/sweeps/{_sweep}", $"/api/sweeps/{_sweep}/results", .. RunAddresses(_sweepRun)],
            });
            var answers = string.Concat(open.Values);
            if (kind == "draft")
                answers.Should().Contain("nobody has seen").And.NotContain("what the runs ran").And.NotContain(_earlier.ToString());
            else
                answers.Should().NotContain("nobody has seen").And.NotContain("draft.csv");
            answers.Should().NotContain(_otherRun.ToString()).And.NotContain(_otherSweep.ToString());

            var item = JsonDocument.Parse(open["/api/shared"]).RootElement;
            item.GetProperty("kind").GetString().Should().Be(kind);
            item.GetProperty("simulation").EnumerateObject().Select(p => p.Name).Should().Equal("id", "name");
        }
    }

    [PostgresFact]
    public async Task ALink_LetsNobodyChangeOrCopyAnything()
    {
        var eve = _factory.SignedIn("user|eve");
        foreach (var kind in new[] { "draft", "run", "sweep" })
        {
            Use(eve, await CreateAsync(kind));
            foreach (var attempt in new Func<Task<HttpResponseMessage>>[]
                     {
                         () => eve.PutAsJsonAsync($"/api/simulations/{_simulation}/current", new { sourceCode = "changed" }),
                         () => eve.PostAsJsonAsync($"/api/simulations/{_simulation}/fork", new { }),
                         () => eve.PostAsJsonAsync($"/api/simulations/{_simulation}/runs", new { }),
                         () => eve.PostAsJsonAsync($"/api/simulations/{_simulation}/links", new { }),
                         () => eve.DeleteAsync($"/api/simulations/{_simulation}"),
                         () => eve.PostAsync($"/api/runs/{_run}/cancel", null),
                         () => eve.DeleteAsync($"/api/runs/{_run}"),
                         () => eve.DeleteAsync($"/api/sweeps/{_sweep}"),
                     })
                (await attempt()).StatusCode.Should().Be(HttpStatusCode.NotFound);
        }
    }

    [PostgresFact]
    public async Task ALinkThatWasSwitchedOff_NeverWorksAgain()
    {
        var visitor = _factory.Anonymous();
        var link = await CreateAsync("run");
        (await CreateAsync("run")).GetRawText().Should().Be(link.GetRawText(), "a run has one address");
        Use(visitor, link);
        (await OpenAsync(visitor)).Should().NotBeEmpty();

        (await _ada.DeleteAsync($"/api/simulations/{_simulation}/links/{link.GetProperty("id").GetGuid()}"))
            .StatusCode.Should().Be(HttpStatusCode.NoContent);

        (await OpenAsync(visitor)).Should().BeEmpty();
        var next = await CreateAsync("run");
        next.GetProperty("url").GetString().Should().NotBe(link.GetProperty("url").GetString());
        (await OpenAsync(visitor)).Should().BeEmpty("the new link has another address");
        Use(visitor, next);
        (await OpenAsync(visitor)).Should().NotBeEmpty();
    }

    [PostgresFact]
    public async Task AnAddressThatWasMadeUp_OpensNothing()
    {
        var link = await CreateAsync("draft");
        var token = TokenOf(link);
        var visitor = _factory.Anonymous();

        foreach (var guess in new[] { token[..32], token[..33], token[33..], $"{Guid.NewGuid():N}{token[32..]}", token + "x", $"{link.GetProperty("id").GetGuid():D}{token[32..]}" })
        {
            visitor.DefaultRequestHeaders.Remove(Header);
            visitor.DefaultRequestHeaders.Add(Header, guess);
            (await OpenAsync(visitor)).Should().BeEmpty(guess);
        }
    }

    [PostgresFact]
    public async Task ADraftLink_ShowsWhatIsSavedNow()
    {
        var visitor = _factory.Anonymous();
        Use(visitor, await CreateAsync("draft"));

        (await _ada.PutAsJsonAsync($"/api/simulations/{_simulation}/current", new { sourceCode = "# saved later" })).EnsureSuccessStatusCode();

        var draft = await visitor.GetFromJsonAsync<JsonElement>($"/api/simulations/{_simulation}");
        draft.GetProperty("currentSourceCode").GetString().Should().Be("# saved later");
        draft.GetProperty("canEdit").GetBoolean().Should().BeFalse();
        draft.GetProperty("versions").GetArrayLength().Should().Be(1);
        draft.GetProperty("draftRevision").ValueKind.Should().Be(JsonValueKind.Null);
    }

    [PostgresFact]
    public async Task OnlyEditors_SeeAndMakeLinks_OfTheirOwnThings()
    {
        var elsewhere = await _ada.CreateSimulationIdAsync();
        var links = $"/api/simulations/{elsewhere}/links";
        (await _ada.PostAsJsonAsync(links, new { runId = _run })).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await _ada.PostAsJsonAsync(links, new { sweepId = _sweep })).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await _ada.PostAsJsonAsync($"/api/simulations/{_simulation}/links", new { runId = _run, sweepId = _sweep }))
            .StatusCode.Should().Be(HttpStatusCode.BadRequest);

        foreach (var kind in new[] { "draft", "run", "sweep" })
            await CreateAsync(kind);
        var list = (await _ada.GetFromJsonAsync<JsonElement>($"/api/simulations/{_simulation}/links")).EnumerateArray().ToList();
        list.Select(l => l.GetProperty("kind").GetString()).Should().BeEquivalentTo("draft", "run", "sweep");
        list.Single(l => l.GetProperty("kind").GetString() == "sweep").GetProperty("runs").GetInt32().Should().Be(1);

        (await _factory.Anonymous().GetAsync($"/api/simulations/{_simulation}/links")).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        (await _factory.SignedIn("user|eve").GetAsync($"/api/simulations/{_simulation}/links")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        var key = _factory.CreateClient();
        key.DefaultRequestHeaders.Authorization = new("Bearer", await ApiKeyTests.MakeKeyAsync(_ada, "read", "write"));
        (await key.GetAsync($"/api/simulations/{_simulation}/links")).StatusCode.Should().Be(HttpStatusCode.Forbidden);

        // A Viewer of the Team reads its simulation, but doesn't share it.
        var member = _factory.SignedIn("user|mia", TestClaims.Team("member"));
        var viewer = _factory.SignedIn("user|vera", TestClaims.Team("viewer"));
        var created = await member.PostAsJsonAsync("/api/workspaces/lab/simulations", new { name = "Ours" });
        var ours = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        (await viewer.GetAsync($"/api/simulations/{ours}")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await viewer.GetAsync($"/api/simulations/{ours}/links")).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await viewer.PostAsJsonAsync($"/api/simulations/{ours}/links", new { })).StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }

    [PostgresFact]
    public async Task ADeletedWorkspacesLinks_AreOffAtOnce()
    {
        var visitor = _factory.Anonymous();
        Use(visitor, await CreateAsync("draft"));
        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<ChaoxDbContext>();
        var workspace = await db.Simulations.Where(s => s.Id == _simulation).Select(s => s.WorkspaceId).SingleAsync();

        await scope.ServiceProvider.GetRequiredService<Chaox.Domain.Simulations.ISimulationRepository>().MakePrivateInWorkspaceAsync(workspace);

        (await OpenAsync(visitor)).Should().BeEmpty();
    }

    /// <summary>Everything that can be read about the simulation: what the visitor gets, by address.</summary>
    private async Task<Dictionary<string, string>> OpenAsync(HttpClient visitor)
    {
        var open = new Dictionary<string, string>();
        foreach (var address in Addresses())
        {
            var response = await visitor.GetAsync(address);
            if (response.IsSuccessStatusCode)
                open[address] = await response.Content.ReadAsStringAsync();
            else
                response.StatusCode.Should().BeOneOf(HttpStatusCode.NotFound, HttpStatusCode.Unauthorized);
        }
        return open;
    }

    private IEnumerable<string> Addresses()
    {
        var simulation = $"/api/simulations/{_simulation}";
        return
        [
            "/api/shared", simulation, $"{simulation}/versions/{_draft}", $"{simulation}/versions/{_earlier}", $"{simulation}/thumbnail",
            $"{simulation}/data", $"{simulation}/data?version=1", $"{simulation}/data/draft.csv", $"{simulation}/data/draft.csv?version=2",
            $"{simulation}/data/earlier.csv", $"{simulation}/data/earlier.csv?version=1",
            $"{simulation}/runs", $"{simulation}/runs?sweep={_sweep}", $"{simulation}/sweeps", $"{simulation}/links",
            .. RunAddresses(_run), .. RunAddresses(_otherRun), .. RunAddresses(_sweepRun),
            $"/api/sweeps/{_sweep}", $"/api/sweeps/{_sweep}/results", $"/api/sweeps/{_sweep}/inputs.zip",
            $"/api/sweeps/{_otherSweep}", $"/api/sweeps/{_otherSweep}/results",
        ];
    }

    private static string[] RunAddresses(Guid run) => [$"/api/runs/{run}", $"/api/runs/{run}/files/run.json", $"/api/runs/{run}/files/metrics.csv"];

    private async Task<Guid> SweepAsync()
    {
        var created = await _ada.PostAsJsonAsync($"/api/simulations/{_simulation}/sweeps", new { axes = new { n = new[] { 1 } } });
        var id = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        await SweepTestSupport.DriveAsync(_factory, _ada, id);
        return id;
    }

    private async Task<JsonElement> CreateAsync(string kind)
    {
        var response = await _ada.PostAsJsonAsync($"/api/simulations/{_simulation}/links", new
        {
            runId = kind == "run" ? _run : (Guid?)null,
            sweepId = kind == "sweep" ? _sweep : (Guid?)null,
        });
        response.StatusCode.Should().Be(HttpStatusCode.OK);
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    private static string TokenOf(JsonElement link)
    {
        var url = new Uri(link.GetProperty("url").GetString()!);
        (url.AbsolutePath, url.Query).Should().Be(("/shared", ""), "what opens the link stays in the fragment, out of every log");
        return url.Fragment[1..];
    }

    private static void Use(HttpClient visitor, JsonElement link)
    {
        visitor.DefaultRequestHeaders.Remove(Header);
        visitor.DefaultRequestHeaders.Add(Header, TokenOf(link));
    }
}
