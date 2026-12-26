using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Users;
using Chaox.Infrastructure.Usage;
using FluentAssertions;
using Jagveer.Platform.Runtime.Accounts;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Workspaces;

/// <summary>
/// A person deleted their account in Accounts (docs/workspaces.md): their Personal workspace goes with everything in it,
/// their Teams keep their content, and their token is refused with 403 <c>account-deleted</c>. The shared packages read
/// Accounts' list and call the eraser. Needs <c>CHAOX_TEST_POSTGRES</c>.
/// </summary>
public class AccountDeletionTests : IAsyncLifetime
{
    private const string Source = "def setup(sim):\n    pass\n\ndef step(sim, dt):\n    pass\n";

    private static readonly string Personal = TestClaims.Personal("ada");

    private static string Team(string role) => TestClaims.Team(role, "acme");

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
    public async Task ADeletedAccount_IsErased_ItsTeamsKeepTheirContent_AndItsTokenIsRefused()
    {
        var adaClaim = $"[{Personal},{Team("owner")}]";
        var ada = OidcTestTokens.Client(_factory, OidcTestTokens.Token("user|ada", adaClaim, name: "Ada"));
        var bob = OidcTestTokens.Client(_factory, OidcTestTokens.Token("user|bob", $"[{Team("member")}]", name: "Bob"));
        (await ada.PostAsJsonAsync("/api/workspaces/ada/simulations", new { name = "Mine", sourceCode = Source }))
            .StatusCode.Should().Be(HttpStatusCode.Created);
        var ours = await ada.PostAsJsonAsync("/api/workspaces/acme/simulations", new { name = "Ours", sourceCode = Source });
        ours.StatusCode.Should().Be(HttpStatusCode.Created);
        var run = await RunsApiTests.StartBatchAsync(ada, (await ours.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid());
        foreach (var member in new[] { ada, bob })
            (await member.PutAsync($"/api/runs/{run}/end-notice", null)).EnsureSuccessStatusCode();

        await RecordAsync("user|ada");
        await EraseAsync("user|ada");
        await EraseAsync("user|never-here");

        (await _database.ScalarAsync("SELECT count(*) FROM \"Users\" WHERE \"Sub\" = 'user|ada'")).Should().Be(0);
        (await _database.TextAsync("SELECT string_agg(\"Name\", ',') FROM \"Simulations\"")).Should().Be("Ours", "the team keeps its content");
        (await _database.ScalarAsync("SELECT count(*) FROM \"Workspaces\" WHERE \"Slug\" = 'ada'")).Should().Be(0);
        (await _database.ScalarAsync("SELECT count(*) FROM \"Workspaces\" WHERE \"Slug\" = 'acme' AND \"DeletedAtUtc\" IS NULL")).Should().Be(1);
        (await _database.ScalarAsync("SELECT count(*) FROM \"WorkspaceMembers\"")).Should().Be(1, "Bob's membership of the team");
        (await _database.ScalarAsync("SELECT count(*) FROM \"EndNotices\"")).Should().Be(1, "only Bob still hears when the run ends");

        // Her token, issued before the deletion, can't start her afresh.
        var refused = await OidcTestTokens.Client(_factory, OidcTestTokens.Token("user|ada", adaClaim, name: "Ada")).GetAsync("/api/workspaces");
        refused.StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await refused.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be("account-deleted");
        (await _database.ScalarAsync("SELECT count(*) FROM \"Users\" WHERE \"Sub\" = 'user|ada'")).Should().Be(0);
        var simulations = await bob.GetItemsAsync("/api/workspaces/acme/simulations");
        simulations.EnumerateArray().Select(s => s.GetProperty("name").GetString()).Should().Equal("Ours");

        // Asked again, there is nothing left to do.
        await EraseAsync("user|ada");
    }

    [PostgresFact]
    public async Task ADeletedAccount_IsHiddenAndRefusedAtOnce_EvenWhileItsErasureIsStuck()
    {
        var adaClaim = $"[{Personal},{Team("owner")}]";
        var ada = OidcTestTokens.Client(_factory, OidcTestTokens.Token("user|ada", adaClaim, name: "Ada"));
        var bob = OidcTestTokens.Client(_factory, OidcTestTokens.Token("user|bob", $"[{Team("member")}]", name: "Bob"));
        var anonymous = _factory.Anonymous();
        var created = await ada.PostAsJsonAsync("/api/workspaces/ada/simulations", new { name = "Mine", sourceCode = Source, isPublic = true });
        created.StatusCode.Should().Be(HttpStatusCode.Created);
        var mine = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        (await ada.PostAsync($"/api/simulations/{mine}/versions", null)).EnsureSuccessStatusCode();
        (await ada.PostAsJsonAsync("/api/workspaces/acme/simulations", new { name = "Ours", sourceCode = Source }))
            .StatusCode.Should().Be(HttpStatusCode.Created);
        var agent = ApiKeyTests.KeyClient(_factory, await ApiKeyTests.MakeKeyAsync(ada, "read"));
        (await agent.GetAsync("/api/workspaces/ada/simulations")).StatusCode.Should().Be(HttpStatusCode.OK);
        // A run of her simulation that can't be stopped yet holds the erasure up.
        (await ada.PostAsJsonAsync($"/api/simulations/{mine}/runs", new { kind = "batch" })).StatusCode.Should().Be(HttpStatusCode.Accepted);
        (await anonymous.GetAsync($"/api/simulations/{mine}")).StatusCode.Should().Be(HttpStatusCode.OK);

        _runner.FailCancels = true;
        await RecordAsync("user|ada");
        await FluentActions.Awaiting(() => EraseAsync("user|ada")).Should().ThrowAsync<Exception>();
        (await _database.ScalarAsync("SELECT count(*) FROM \"Simulations\" WHERE \"Name\" = 'Mine'")).Should().Be(1, "the erasure is stuck");

        // Meanwhile nothing of hers is shown, her key and her sign-in are refused; the team carries on.
        (await anonymous.GetAsync($"/api/simulations/{mine}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await anonymous.GetItemsAsync("/api/simulations")).GetArrayLength().Should().Be(0);
        (await agent.GetAsync("/api/workspaces/ada/simulations")).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        var refused = await ada.GetAsync("/api/workspaces");
        refused.StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await refused.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be("account-deleted");
        (await bob.GetItemsAsync("/api/workspaces/acme/simulations")).GetArrayLength().Should().Be(1);

        // The next try finishes.
        _runner.FailCancels = false;
        await EraseAsync("user|ada");
        (await _database.ScalarAsync("SELECT count(*) FROM \"Users\" WHERE \"Sub\" = 'user|ada'")).Should().Be(0);
        (await _database.ScalarAsync("SELECT count(*) FROM \"Runs\"")).Should().Be(0);
        (await _database.TextAsync("SELECT string_agg(\"Name\", ',') FROM \"Simulations\"")).Should().Be("Ours");
    }

    /// <summary>What reading Accounts' list of deleted accounts leaves.</summary>
    private Task RecordAsync(string sub) => _factory.ExecuteDbContextAsync(async db =>
    {
        db.Add(new DeletedAccount { Subject = sub, EventId = 7, DeletedAt = DateTimeOffset.UtcNow, RecordedAt = DateTimeOffset.UtcNow });
        await db.SaveChangesAsync();
    });

    private async Task EraseAsync(string sub)
    {
        await using var scope = _factory.Services.CreateAsyncScope();
        await scope.ServiceProvider.GetRequiredService<IAccountEraser>().EraseAsync(sub, CancellationToken.None);
    }
}
