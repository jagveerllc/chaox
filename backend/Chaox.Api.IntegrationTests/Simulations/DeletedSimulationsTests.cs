using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.TestSupport;
using FluentAssertions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Simulations;

/// <summary>
/// The Deleted list: a deleted simulation is gone for everyone, stays there for 30 days, and comes back as it was. After
/// that, or once somebody deletes it for good, it is erased.
/// </summary>
public class DeletedSimulationsTests : IAsyncLifetime
{
    private readonly MutableTime _time = new(DateTimeOffset.UtcNow);
    private ChaoxApiFactory _factory = null!;
    private HttpClient _mia = null!;

    public Task InitializeAsync()
    {
        _factory = ApiKeyTests.OidcFactory(new FakeCloudRunner(), time: _time);
        _mia = _factory.SignedIn("user|mia", TestClaims.Team("member"));
        return Task.CompletedTask;
    }

    public async Task DisposeAsync() => await _factory.DisposeAsync();

    [PostgresFact]
    public async Task ADeletedSimulation_IsGoneForEveryone_UntilItIsRestoredAsItWas()
    {
        var simulation = await CreateAsync("Tides");
        (await _mia.PostAsync($"/api/simulations/{simulation}/versions", null)).EnsureSuccessStatusCode();
        var run = await RunsApiTests.StartBatchAsync(_mia, simulation);
        var sweep = (await (await _mia.PostAsJsonAsync($"/api/simulations/{simulation}/sweeps", new { axes = new { n = new[] { 1 } } }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        var fork = (await (await _mia.PostAsJsonAsync($"/api/simulations/{simulation}/fork", new { workspace = "lab" }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        string[] pages =
        [
            $"/api/simulations/{simulation}", $"/api/simulations/{simulation}/runs", $"/api/simulations/{simulation}/sweeps",
            $"/api/simulations/{simulation}/data", $"/api/runs/{run}", $"/api/sweeps/{sweep}"
        ];
        async Task<HttpStatusCode[]> OpenAsync() => await Task.WhenAll(pages.Select(async page => (await _mia.GetAsync(page)).StatusCode));
        async Task<Guid[]> ListedAsync() =>
        [
            .. await _mia.GetIdsAsync("/api/workspaces/lab/simulations"), .. await _mia.GetIdsAsync("/api/simulations"),
            .. await _mia.GetIdsAsync("/api/workspaces/lab/runs"), .. await _mia.GetIdsAsync("/api/workspaces/lab/sweeps")
        ];
        (await OpenAsync()).Should().OnlyContain(status => status == HttpStatusCode.OK);
        var listed = await ListedAsync();
        listed.Should().Contain([simulation, run, sweep]);

        (await _mia.DeleteAsync($"/api/simulations/{simulation}")).StatusCode.Should().Be(HttpStatusCode.NoContent);

        (await OpenAsync()).Should().OnlyContain(status => status == HttpStatusCode.NotFound);
        (await ListedAsync()).Should().Equal(fork);
        (await _mia.DeleteAsync($"/api/simulations/{simulation}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        var deleted = (await DeletedAsync()).EnumerateArray().Should().ContainSingle().Subject;
        deleted.GetProperty("id").GetGuid().Should().Be(simulation);
        deleted.GetProperty("name").GetString().Should().Be("Tides");
        deleted.GetProperty("eraseAtUtc").GetDateTime().Should().BeCloseTo(_time.Now.UtcDateTime.AddDays(30), TimeSpan.FromMilliseconds(1));
        (await _factory.EraseSimulationsAsync()).Should().Be(0);

        (await RestoreAsync(_mia, simulation)).Should().Be(HttpStatusCode.NoContent);

        (await OpenAsync()).Should().OnlyContain(status => status == HttpStatusCode.OK);
        (await ListedAsync()).Should().BeEquivalentTo(listed);
        (await DeletedAsync()).GetArrayLength().Should().Be(0);
        (await RestoreAsync(_mia, simulation)).Should().Be(HttpStatusCode.NotFound, "it isn't in the list any more");
    }

    [PostgresFact]
    public async Task TheListIsNewestFirst_AndAfterItsDaysASimulationIsErased()
    {
        var (first, second) = (await CreateAsync("First"), await CreateAsync("Second"));
        (await _mia.DeleteAsync($"/api/simulations/{first}")).EnsureSuccessStatusCode();
        _time.Now += TimeSpan.FromDays(1);
        (await _mia.DeleteAsync($"/api/simulations/{second}")).EnsureSuccessStatusCode();
        (await _mia.GetIdsOneByOneAsync("/api/workspaces/lab/simulations/deleted")).Should().Equal(second, first);

        _time.Now += TimeSpan.FromDays(29);

        (await _mia.GetIdsAsync("/api/workspaces/lab/simulations/deleted")).Should().Equal(second);
        (await RestoreAsync(_mia, first)).Should().Be(HttpStatusCode.NotFound);
        (await _factory.EraseSimulationsAsync()).Should().Be(1);
        (await RestoreAsync(_mia, second)).Should().Be(HttpStatusCode.NoContent);
    }

    [PostgresFact]
    public async Task OnlyWhatIsInTheList_CanBeDeletedForGood()
    {
        var simulation = await CreateAsync("Tides");
        (await _mia.DeleteAsync($"/api/simulations/{simulation}?permanent=true")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await _mia.GetAsync($"/api/simulations/{simulation}")).StatusCode.Should().Be(HttpStatusCode.OK);

        await _mia.DeleteForGoodAsync(simulation);

        (await DeletedAsync()).GetArrayLength().Should().Be(0);
        (await RestoreAsync(_mia, simulation)).Should().Be(HttpStatusCode.NotFound);
        (await _factory.EraseSimulationsAsync()).Should().Be(1);
        (await _factory.EraseSimulationsAsync()).Should().Be(0);
    }

    [PostgresFact]
    public async Task OnlyEditors_SeeAndChangeTheList()
    {
        var simulation = await CreateAsync("Tides");
        (await _mia.DeleteAsync($"/api/simulations/{simulation}")).EnsureSuccessStatusCode();
        const string list = "/api/workspaces/lab/simulations/deleted";
        var key = _factory.CreateClient();
        key.DefaultRequestHeaders.Authorization = new("Bearer", await ApiKeyTests.MakeKeyAsync(_mia, "read", "write"));

        foreach (var (client, expected) in new[]
                 {
                     (_factory.SignedIn("user|vera", TestClaims.Team("viewer")), HttpStatusCode.Forbidden),
                     (_factory.SignedIn("user|eve"), HttpStatusCode.NotFound),
                     (key, HttpStatusCode.Forbidden),
                     (_factory.Anonymous(), HttpStatusCode.Unauthorized)
                 })
        {
            (await client.GetAsync(list)).StatusCode.Should().Be(expected);
            (await RestoreAsync(client, simulation)).Should().Be(expected);
            (await client.DeleteAsync($"/api/simulations/{simulation}?permanent=true")).StatusCode.Should().Be(expected);
        }
        (await _mia.GetIdsAsync(list)).Should().Equal(simulation);
    }

    [PostgresFact]
    public async Task DeletedOnes_DontCountForThePlan_SoAFullWorkspaceCantRestore()
    {
        var full = _factory.SignedIn("user|bob", TestClaims.Team("member", "small", TestClaims.Limited("simulations", 1)));
        async Task<HttpResponseMessage> AddAsync() => await full.PostAsJsonAsync("/api/workspaces/small/simulations", new { name = "One" });
        var first = (await (await AddAsync()).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        (await AddAsync()).StatusCode.Should().Be(HttpStatusCode.PaymentRequired);
        (await full.DeleteAsync($"/api/simulations/{first}")).EnsureSuccessStatusCode();
        var second = (await (await AddAsync()).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();

        (await RestoreAsync(full, first)).Should().Be(HttpStatusCode.PaymentRequired);
        (await full.GetIdsAsync("/api/workspaces/small/simulations/deleted")).Should().Equal(first);

        (await full.DeleteAsync($"/api/simulations/{second}")).EnsureSuccessStatusCode();
        (await RestoreAsync(full, first)).Should().Be(HttpStatusCode.NoContent);
    }

    private async Task<Guid> CreateAsync(string name)
    {
        var created = await _mia.PostAsJsonAsync("/api/workspaces/lab/simulations", new { name, isPublic = true });
        created.EnsureSuccessStatusCode();
        return (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
    }

    private Task<JsonElement> DeletedAsync() => _mia.GetItemsAsync("/api/workspaces/lab/simulations/deleted");

    private static async Task<HttpStatusCode> RestoreAsync(HttpClient client, Guid simulation) =>
        (await client.PostAsync($"/api/simulations/{simulation}/restore", null)).StatusCode;
}
