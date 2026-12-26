using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.IntegrationTests.Gallery;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Domain.Usage;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Usage;
using FluentAssertions;
using Jagveer.Platform.Runtime.Accounts;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Workspaces;

/// <summary>
/// A Team that Accounts deleted (docs/workspaces.md) is hidden at once and its content erased (simulations with their
/// thumbnails, runs and sweeps without one), then its memberships; an erasure that stops partway is finished by the next
/// one; an older claim can't bring the Team back, a newer one can. The shared packages ask Accounts about every Team on
/// the eraser's list. Needs <c>CHAOX_TEST_POSTGRES</c>.
/// </summary>
public class TeamDeletionTests : IAsyncLifetime
{
    private const string Source = "def setup(sim):\n    pass\n\ndef step(sim, dt):\n    pass\n";

    private static readonly string Personal = TestClaims.Personal("ada");

    private static string Team(string slug, string role, int revision) => TestClaims.Team(role, slug, revision: revision);

    private readonly FakeCloudRunner _runner = new();
    private readonly InMemoryObjectStorage _storage = new();
    private TemporaryDatabase _database = null!;
    private ChaoxApiFactory _factory = null!;

    public Task InitializeAsync()
    {
        _database = TemporaryDatabase.Create();
        _factory = new ChaoxApiFactory(
            new Dictionary<string, string?>
            {
                ["ConnectionStrings:Database"] = _database.ConnectionString,
                ["CloudRunner:BaseUrl"] = "http://cloudrunner.test",
                ["Storage:Provider"] = "s3",
                ["Storage:Bucket"] = "chaox",
                ["Storage:S3:Endpoint"] = "http://127.0.0.1:1"
            },
            services => RunsApiTests.Replace(services, _runner, _storage));
        return Task.CompletedTask;
    }

    public async Task DisposeAsync()
    {
        await _factory.DisposeAsync();
        await _database.DisposeAsync();
    }

    [PostgresFact]
    public async Task ATeamDeletedInAccounts_IsHidden_AndItsContentErased()
    {
        var ada = OidcTestTokens.Client(_factory, OidcTestTokens.Token(
            "user|ada", $"[{Personal},{Team("acme", "owner", 3)},{Team("lab", "owner", 3)}]", name: "Ada"));
        var bob = OidcTestTokens.Client(_factory, OidcTestTokens.Token("user|bob", $"[{Team("acme", "member", 3)}]", name: "Bob"));
        var anonymous = _factory.Anonymous();
        var ours = await CreateAsync(ada, "acme", "Ours");
        (await ada.PostAsync($"/api/simulations/{ours}/versions", null)).EnsureSuccessStatusCode();
        (await GalleryApiTests.PutThumbnailAsync(ada, ours, TestPng.Create(16, 10))).EnsureSuccessStatusCode();
        await CreateAsync(ada, "ada", "Mine");
        await CreateAsync(ada, "lab", "Lab's");
        // A run without a simulation, still running when the team goes.
        (await ada.PostAsJsonAsync("/api/workspaces/acme/runs", new { source = Source, kind = "batch" })).IsSuccessStatusCode.Should().BeTrue();
        // And a sweep that hasn't started.
        (await ada.PostAsJsonAsync("/api/workspaces/acme/sweeps", new { source = Source, axes = new { n = new[] { 1, 2 } } })).EnsureSuccessStatusCode();
        (await bob.GetAsync("/api/workspaces")).EnsureSuccessStatusCode();
        _storage.Objects.Keys.Should().Contain(k => k.Contains($"simulations/{ours}/thumbnail/"));

        // Accounts is asked about every Team, and never about a Personal workspace.
        (await TeamsAsync()).Should().Equal("ws_acme", "ws_lab");
        (await TeamsAsync(after: "ws_acme")).Should().Equal("ws_lab");
        (await anonymous.GetAsync($"/api/simulations/{ours}")).StatusCode.Should().Be(HttpStatusCode.OK);

        // Acme is deleted. The run can't be stopped yet: Acme is hidden at once, the rest waits.
        _runner.FailCancels = true;
        await FluentActions.Awaiting(() => EraseAsync("ws_acme", 4)).Should().ThrowAsync<Exception>();
        (await TeamsAsync()).Should().Equal("ws_acme", "ws_lab");
        foreach (var reader in new[] { ada, bob, anonymous })
            (await reader.GetAsync($"/api/simulations/{ours}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await anonymous.GetItemsAsync("/api/simulations")).GetArrayLength().Should().Be(0);
        (await bob.GetAsync("/api/workspaces/acme/simulations")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await bob.PostAsJsonAsync("/api/workspaces/acme/simulations", new { name = "Late", sourceCode = Source }))
            .StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await _database.ScalarAsync("SELECT count(*) FROM \"Runs\"")).Should().Be(1, "the run that couldn't be stopped");

        // The next try finishes: Acme's content and memberships are gone, the rest stays; Acme isn't asked about again.
        _runner.FailCancels = false;
        await EraseAsync("ws_acme", 4);
        (await _database.TextAsync("SELECT string_agg(\"Name\", ',' ORDER BY \"Name\") FROM \"Simulations\"")).Should().Be("Lab's,Mine");
        (await _database.ScalarAsync("SELECT count(*) FROM \"Runs\"")).Should().Be(0);
        (await _database.ScalarAsync("SELECT count(*) FROM \"Sweeps\"")).Should().Be(0);
        _storage.Objects.Keys.Should().NotContain(k => k.Contains(ours.ToString()));
        (await _database.ScalarAsync(
            "SELECT count(*) FROM \"WorkspaceMembers\" m JOIN \"Workspaces\" w ON w.\"Id\" = m.\"WorkspaceId\" WHERE w.\"ExternalId\" = 'ws_acme'"))
            .Should().Be(0);
        (await _database.ScalarAsync(
            "SELECT count(*) FROM \"Workspaces\" WHERE \"ExternalId\" = 'ws_acme' AND \"DeletedAtUtc\" IS NOT NULL AND \"Revision\" = 4"))
            .Should().Be(1);
        (await TeamsAsync()).Should().Equal("ws_lab");

        // A token from before the deletion (an older revision) doesn't bring Acme back; a newer revision does, empty.
        var stale = OidcTestTokens.Client(_factory, OidcTestTokens.Token("user|bob", $"[{Team("acme", "member", 3)}]", name: "Bob"));
        (await stale.GetAsync("/api/workspaces/acme/simulations")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await _database.ScalarAsync("""
            SELECT count(*) FROM "WorkspaceMembers" m JOIN "Workspaces" w ON w."Id" = m."WorkspaceId"
            WHERE w."ExternalId" = 'ws_acme'
            """)).Should().Be(0);
        (await _database.ScalarAsync("""
            SELECT count(*) FROM "Workspaces" WHERE "ExternalId" = 'ws_acme' AND "ErasedAtUtc" IS NOT NULL
            """)).Should().Be(1);
        var restored = OidcTestTokens.Client(_factory, OidcTestTokens.Token("user|bob", $"[{Team("acme", "member", 5)}]", name: "Bob"));
        (await restored.GetItemsAsync("/api/workspaces/acme/simulations")).GetArrayLength().Should().Be(0);
    }

    [PostgresFact]
    public async Task ModelUsageItsRunsLeft_IsReleased_ThenErasedWithTheTeam()
    {
        var ada = OidcTestTokens.Client(_factory, OidcTestTokens.Token("user|ada", $"[{Team("acme", "owner", 3)}]", name: "Ada"));
        (await ada.GetAsync("/api/workspaces")).EnsureSuccessStatusCode();
        var acme = Guid.Parse((await _database.TextAsync("SELECT \"Id\"::text FROM \"Workspaces\" WHERE \"ExternalId\" = 'ws_acme'"))!);
        // Left by runs deleted before a run's usage went with it: one settled, one still holding a reservation.
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var settled = new RunLlmUsage(Guid.NewGuid(), acme);
            settled.Close(DateTime.UtcNow).Should().BeTrue();
            settled.MarkSettled();
            var open = new RunLlmUsage(Guid.NewGuid(), acme);
            open.AddBlock("res-orphan", 500).Should().BeTrue();
            var usage = scope.ServiceProvider.GetRequiredService<ChaoxDbContext>();
            usage.RunLlmUsages.AddRange(settled, open);
            await usage.SaveChangesAsync();
        }

        await EraseAsync("ws_acme", 4);

        _factory.Meter.Released.Select(r => r.Id).Should().Equal("res-orphan");
        (await _database.ScalarAsync("SELECT count(*) FROM \"RunLlmUsages\"")).Should().Be(0);
    }

    private static async Task<Guid> CreateAsync(HttpClient client, string slug, string name)
    {
        var created = await client.PostAsJsonAsync($"/api/workspaces/{slug}/simulations", new { name, sourceCode = Source, isPublic = true });
        created.StatusCode.Should().Be(HttpStatusCode.Created);
        return (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
    }

    private async Task EraseAsync(string id, long revision)
    {
        await using var scope = _factory.Services.CreateAsyncScope();
        await scope.ServiceProvider.GetRequiredService<ITeamEraser>().EraseAsync(id, revision, CancellationToken.None);
    }

    private async Task<IReadOnlyList<string>> TeamsAsync(string? after = null)
    {
        await using var scope = _factory.Services.CreateAsyncScope();
        return await scope.ServiceProvider.GetRequiredService<ITeamEraser>().ListAsync(after, 100, CancellationToken.None);
    }
}
