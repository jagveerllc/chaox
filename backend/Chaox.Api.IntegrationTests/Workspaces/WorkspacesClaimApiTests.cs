using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.TestSupport;
using FluentAssertions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Workspaces;

/// <summary>
/// The workspaces in an access token on a real database: Chaox's copy follows them (new ones, roles, ones that went), the
/// newest wins, and what the plan includes is applied. How the claim is read is tested with the shared packages.
/// Needs <c>CHAOX_TEST_POSTGRES</c>.
/// </summary>
public class WorkspacesClaimApiTests : IAsyncLifetime
{
    private const string Source = "def setup(sim):\n    pass\n\ndef step(sim, dt):\n    pass\n";

    private static readonly string Personal = TestClaims.Personal("user|ada", TestClaims.Limited("simulations", 1));

    private TemporaryDatabase _database = null!;
    private ChaoxApiFactory _factory = null!;

    public Task InitializeAsync()
    {
        _database = TemporaryDatabase.Create();
        _factory = Factory(_database);
        return Task.CompletedTask;
    }

    public async Task DisposeAsync()
    {
        await _factory.DisposeAsync();
        await _database.DisposeAsync();
    }

    [PostgresFact]
    public async Task ATokenWithoutWorkspaces_IsAccountNotReady_AndChangesNothing()
    {
        await ShouldBeProblemAsync(await Ada(TestClaims.None).GetAsync("/api/auth/me"), HttpStatusCode.Forbidden, "account-not-ready");
        await ShouldBeProblemAsync(await Ada(TestClaims.None).GetAsync("/api/workspaces"), HttpStatusCode.Forbidden, "account-not-ready");

        (await Ada($"[{Personal}]").GetAsync("/api/workspaces")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await Ada(TestClaims.None).GetAsync("/api/workspaces/ada/simulations")).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await _database.ScalarAsync("SELECT count(*) FROM \"WorkspaceMembers\"")).Should().Be(1);
    }

    [PostgresFact]
    public async Task ANewRoleApplies_AndAWorkspaceThatIsntListedGoes_ButStaysStored()
    {
        var workspaces = await Ada($"[{Personal},{TestClaims.Team("admin")}]").GetFromJsonAsync<JsonElement>("/api/workspaces");
        workspaces.EnumerateArray().Select(w => (Text(w, "slug"), Text(w, "role"), Text(w, "externalId")))
            .Should().Equal(("ada", "Owner", "ws_ada"), ("lab", "Admin", "ws_lab"));
        workspaces[0].GetProperty("entitlements").GetProperty("limits").GetProperty("simulations").GetInt32().Should().Be(1);

        var viewer = Ada($"[{Personal},{TestClaims.Team("viewer")}]");
        Text((await viewer.GetFromJsonAsync<JsonElement>("/api/workspaces"))[1], "role").Should().Be("Viewer");
        (await viewer.PostAsJsonAsync("/api/workspaces/lab/simulations", new { name = "No", sourceCode = Source }))
            .StatusCode.Should().Be(HttpStatusCode.Forbidden);

        var left = Ada($"[{Personal}]");
        (await left.GetFromJsonAsync<JsonElement>("/api/workspaces")).GetArrayLength().Should().Be(1);
        (await left.GetAsync("/api/workspaces/lab/simulations")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await _database.ScalarAsync("SELECT count(*) FROM \"Workspaces\" WHERE \"ExternalId\" = 'ws_lab'")).Should().Be(1);

        (await Ada("[]").GetFromJsonAsync<JsonElement>("/api/workspaces")).GetArrayLength().Should().Be(0, "an empty list is a list too");
    }

    [PostgresFact]
    public async Task AMembersOldList_NeverRollsBackASharedWorkspace()
    {
        await SeenByAsync("user|ada", Acme("acme-inc", "Acme Inc", 8, TestClaims.Plan(["ai"])));

        // Bob's token is as new as Ada's. Only the revision says that what it has of Acme is from before.
        var bob = await SeenByAsync("user|bob", Acme("acme", "Acme", 7, role: "viewer"));
        Text(bob["ws_acme"], "slug").Should().Be("acme-inc");
        Text(bob["ws_acme"], "name").Should().Be("Acme Inc");
        Features(bob["ws_acme"]).Should().Equal("ai");
        Text(bob["ws_acme"], "role").Should().Be("Viewer", "his own role is always his list's");

        var carol = await SeenByAsync("user|carol", Acme("acme-inc", "Acme Inc", 8, TestClaims.Plan(["ai", "cloud"])));
        Features(carol["ws_acme"]).Should().Equal(["ai", "cloud"], "the same revision, from a server of Accounts that has the new catalog");

        var dave = await SeenByAsync("user|dave", Acme("acme", "Acme Ltd", 9));
        Text(dave["ws_acme"], "slug").Should().Be("acme");
        Text(dave["ws_acme"], "name").Should().Be("Acme Ltd");
        Features(dave["ws_acme"]).Should().Equal("ai", "cloud");
    }

    [PostgresFact]
    public async Task TwoWorkspacesCanSwapTheirAddresses()
    {
        await SeenByAsync("user|ada", Acme("acme", "Acme", 1), Beta("beta", 1));

        var swapped = await SeenByAsync("user|ada", Acme("beta", "Acme", 2), Beta("acme", 2));

        Text(swapped["ws_acme"], "slug").Should().Be("beta");
        Text(swapped["ws_beta"], "slug").Should().Be("acme");
    }

    [PostgresFact]
    public async Task AnAddressGoesToTheWorkspaceThatHasItNow_AndTheOtherMovesAside_UntilItIsFree()
    {
        await SeenByAsync("user|ada", Acme("acme", "Acme", 2), Beta("beta", 2));

        // Beta took over "acme". Acme's own new address isn't known here until one of its members comes by.
        await SeenByAsync("user|bob", Beta("acme", 5));
        (await SlugAsync("ws_beta")).Should().Be("acme");
        (await SlugAsync("ws_acme")).Should().MatchRegex("^acme-[0-9a-f]{8}$");

        await SeenByAsync("user|bob", Beta("beta", 6));
        await SeenByAsync("user|carol", Acme("acme", "Acme", 2));
        (await SlugAsync("ws_acme")).Should().Be("acme", "nobody else has it now");
    }

    [PostgresFact]
    public async Task ANewerTokenWithTheSameList_CorrectsWhatAnotherServerStoredInBetween()
    {
        var now = DateTime.UtcNow;
        var viewer = $"[{Personal},{TestClaims.Team("viewer")}]";
        await using var other = Factory(_database);
        (await Ada(viewer, now.AddSeconds(-30)).GetAsync("/api/workspaces")).EnsureSuccessStatusCode();
        await RoleAsync(OidcTestTokens.Client(other, Token($"[{Personal},{TestClaims.Team("admin")}]", now.AddSeconds(-20))), "Admin");

        await RoleAsync(Ada(viewer, now.AddSeconds(-10)), "Viewer");

        static async Task RoleAsync(HttpClient client, string role) =>
            Text((await client.GetFromJsonAsync<JsonElement>("/api/workspaces"))[1], "role").Should().Be(role);
    }

    [PostgresFact]
    public async Task AnOlderToken_NeverOverwritesANewerList()
    {
        (await Ada($"[{Personal},{TestClaims.Team("admin")}]").GetAsync("/api/workspaces")).EnsureSuccessStatusCode();

        // A request that still has the token from before the refresh reaches another server.
        await using var other = Factory(_database);
        (await OidcTestTokens.Client(other, Token($"[{Personal}]", DateTime.UtcNow.AddMinutes(-4))).GetAsync("/api/workspaces")).EnsureSuccessStatusCode();

        (await _database.ScalarAsync("SELECT count(*) FROM \"WorkspaceMembers\"")).Should().Be(2);
    }

    [PostgresFact]
    public async Task AListThatCantBeRead_ChangesNothing()
    {
        (await Ada($"[{Personal},{TestClaims.Team("member")}]").GetAsync("/api/workspaces")).EnsureSuccessStatusCode();

        var workspaces = await Ada($"[{TestClaims.Team("superuser")}]").GetFromJsonAsync<JsonElement>("/api/workspaces");

        workspaces.EnumerateArray().Select(w => Text(w, "slug")).Should().Equal("ada", "lab");
    }

    [PostgresFact]
    public async Task AWorkspaceWithoutChaox_IsListed_AndItsContentRefused_AlsoOutsideTheWorkspacesRoutes()
    {
        var included = Ada($"[{Personal},{TestClaims.Team("member")}]");
        var created = await included.PostAsJsonAsync("/api/workspaces/lab/simulations", new { name = "Orbit", sourceCode = Source, isPublic = false });
        created.EnsureSuccessStatusCode();
        var simulation = $"/api/simulations/{Text(await created.Content.ReadFromJsonAsync<JsonElement>(), "id")}";
        (await included.GetAsync(simulation)).StatusCode.Should().Be(HttpStatusCode.OK);

        var excluded = Ada($"[{Personal},{TestClaims.Team("member").Replace("\"chaox\":", "\"other\":")}]");
        (await excluded.GetFromJsonAsync<JsonElement>("/api/workspaces"))[1]
            .GetProperty("entitlements").GetProperty("included").GetBoolean().Should().BeFalse();

        foreach (var path in new[] { "/api/workspaces/lab/simulations", simulation, $"{simulation}/runs" })
            await ShouldBeProblemAsync(await excluded.GetAsync(path), HttpStatusCode.Forbidden, "product-not-included");
        await ShouldBeProblemAsync(
            await excluded.PostAsJsonAsync($"{simulation}/check", new { }), HttpStatusCode.Forbidden, "product-not-included");
        await ShouldBeProblemAsync(
            await excluded.PostAsJsonAsync("/api/workspaces/lab/ai/turns", new { messages = Array.Empty<object>() }),
            HttpStatusCode.Forbidden, "product-not-included");
    }

    [PostgresFact]
    public async Task ThePlansLimits_Answer402_WithWhereToUpgrade()
    {
        var ada = Ada($"[{Personal}]");
        (await ada.PostAsJsonAsync("/api/workspaces/ada/simulations", new { name = "One", sourceCode = Source })).EnsureSuccessStatusCode();

        var refused = await ada.PostAsJsonAsync("/api/workspaces/ada/simulations", new { name = "Two", sourceCode = Source });

        var problem = await ShouldBeProblemAsync(refused, HttpStatusCode.PaymentRequired, "limit-reached");
        Text(problem.GetProperty("links"), "upgrade").Should().StartWith("https://account.example.com/billing?product=chaox");
    }

    private static string Acme(string slug, string name, long revision, string? plan = null, string role = "member") =>
        Team("ws_acme", slug, name, revision, plan, role);

    private static string Beta(string slug, long revision) => Team("ws_beta", slug, "Beta", revision);

    private static string Team(string id, string slug, string name, long revision, string? plan = null, string role = "member") => $$"""
        { "id": "{{id}}", "slug": "{{slug}}", "name": "{{name}}", "kind": "team", "role": "{{role}}", "v": {{revision}},
          "products": { "chaox": {{plan ?? TestClaims.FullPlan}} } }
        """;

    /// <summary>What someone's workspaces are after a request with <paramref name="entries"/>, by their id in Accounts.</summary>
    private async Task<Dictionary<string, JsonElement>> SeenByAsync(string sub, params string[] entries) =>
        (await OidcTestTokens.Client(_factory, OidcTestTokens.Token(sub, $"[{string.Join(',', entries)}]"))
            .GetFromJsonAsync<JsonElement>("/api/workspaces")).EnumerateArray().ToDictionary(w => Text(w, "externalId")!);

    private Task<string?> SlugAsync(string id) => _database.TextAsync($"SELECT \"Slug\" FROM \"Workspaces\" WHERE \"ExternalId\" = '{id}'");

    private static async Task<JsonElement> ShouldBeProblemAsync(HttpResponseMessage response, HttpStatusCode status, string type)
    {
        response.StatusCode.Should().Be(status);
        var problem = await response.Content.ReadFromJsonAsync<JsonElement>();
        Text(problem, "type").Should().Be(type);
        return problem;
    }

    private static string? Text(JsonElement element, string property) => element.GetProperty(property).GetString();

    private static IEnumerable<string?> Features(JsonElement workspace) =>
        workspace.GetProperty("entitlements").GetProperty("features").EnumerateArray().Select(f => f.GetString());

    private HttpClient Ada(string workspaces, DateTime? issuedAt = null) => OidcTestTokens.Client(_factory, Token(workspaces, issuedAt));

    private static string Token(string workspaces, DateTime? issuedAt) => OidcTestTokens.Token("user|ada", workspaces, issuedAt);

    private static ChaoxApiFactory Factory(TemporaryDatabase database) =>
        new(
            new Dictionary<string, string?>
            {
                ["ConnectionStrings:Database"] = database.ConnectionString
            });
}
