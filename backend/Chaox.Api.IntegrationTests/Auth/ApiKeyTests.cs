using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Domain.Users;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Users;
using FluentAssertions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Auth;

/// <summary>
/// API keys (C13): what one may do on <c>/api</c>, always within its person's role, and Chaox's rules for making one. The
/// shared package has its own tests of the rest.
/// </summary>
public class ApiKeyTests
{
    [PostgresFact]
    public async Task AKeyIsForOneWorkspace_AndOnlyItsMembersMakeThem()
    {
        await using var factory = OidcFactory();
        var ada = factory.SignedIn("user|ada", TestClaims.Team("member"));
        var bob = factory.SignedIn("user|bob");
        var personal = await MakeKeyAsync(ada, "read", "run");
        var team = await MakeKeyAsync(ada, ["read"], null, "lab");

        personal.Should().MatchRegex("^chx_[0-9A-Za-z_-]{43}$");
        foreach (var (key, slug) in new[] { (personal, "ada"), (team, "lab") })
        {
            (await SlugsAsync(KeyClient(factory, key))).Should().Equal(slug);
            var listed = (await ada.GetFromJsonAsync<JsonElement>(Keys(slug))).GetProperty("items").EnumerateArray().Single();
            listed.GetProperty("prefix").GetString().Should().Be(key[..10]);
        }
        (await bob.GetAsync(Keys("lab"))).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await bob.PostAsJsonAsync(Keys("lab"), new { name = "x", scopes = new[] { "read" } })).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [PostgresFact]
    public async Task OwnersAndAdmins_SeeWhoseKeysThereAre_AndOthersOnlyTheirOwn()
    {
        await using var factory = OidcFactory();
        var ada = factory.SignedIn("user|ada", TestClaims.Team("owner"));
        var bob = factory.SignedIn("user|bob", TestClaims.Team("member"));
        await MakeKeyAsync(ada, ["read"], null, "lab");
        await MakeKeyAsync(bob, ["read"], null, "lab");

        var everyones = (await ada.GetFromJsonAsync<JsonElement>(Keys("lab"))).GetProperty("items").EnumerateArray().ToList();
        everyones.Select(key => key.GetProperty("mine").GetBoolean()).Should().Equal(false, true);
        everyones.Should().OnlyContain(key => key.GetProperty("owner").GetString() != null);
        (await bob.GetFromJsonAsync<JsonElement>(Keys("lab"))).GetProperty("items").EnumerateArray().Single().GetProperty("mine").GetBoolean().Should().BeTrue();

        (await ada.DeleteAsync($"{Keys("lab")}/{everyones[0].GetProperty("id").GetString()}")).StatusCode.Should().Be(HttpStatusCode.NoContent);
        (await bob.GetFromJsonAsync<JsonElement>(Keys("lab"))).GetProperty("items").GetArrayLength().Should().Be(0);
    }

    [PostgresFact]
    public async Task AKeyCantManageKeys()
    {
        await using var factory = OidcFactory();
        var ada = factory.SignedIn("user|ada");
        var agent = KeyClient(factory, await MakeKeyAsync(ada, "read", "run", "write"));

        foreach (var response in new[]
                 {
                     await agent.GetAsync(Keys("ada")),
                     await agent.PostAsJsonAsync(Keys("ada"), new { name = "more", scopes = new[] { "read" } }),
                     await agent.DeleteAsync($"{Keys("ada")}/{Guid.NewGuid()}")
                 })
        {
            response.StatusCode.Should().Be(HttpStatusCode.Forbidden);
            (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be("insufficient-scope");
        }
    }

    [PostgresFact]
    public async Task OnTheApi_AKeyReadsAndRuns_WithinItsScopes()
    {
        var runner = new FakeCloudRunner { CompleteOnSubmit = true };
        await using var factory = OidcFactory(runner);
        var ada = factory.SignedIn("user|ada");
        var simulation = await ada.CreateSimulationIdAsync();
        var reader = KeyClient(factory, await MakeKeyAsync(ada, "read"));
        var runnerKey = KeyClient(factory, await MakeKeyAsync(ada, "read", "run"));
        var writer = KeyClient(factory, await MakeKeyAsync(ada, "read", "run", "write"));

        (await reader.GetAsync($"/api/simulations/{simulation}")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await reader.GetAsync("/api/workspaces")).StatusCode.Should().Be(HttpStatusCode.OK, "stored memberships, no claim needed");
        var refused = await reader.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch" });
        refused.StatusCode.Should().Be(HttpStatusCode.Forbidden);
        var problem = await refused.Content.ReadFromJsonAsync<JsonElement>();
        problem.GetProperty("type").GetString().Should().Be("insufficient-scope");
        problem.GetProperty("scope").GetString().Should().Be("run");

        (await runnerKey.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { kind = "batch" })).StatusCode.Should().Be(HttpStatusCode.Accepted);
        (await runnerKey.PostAsJsonAsync($"/api/simulations/{simulation}/check", new { })).StatusCode.Should().Be(HttpStatusCode.OK);

        // Saving, publishing and deleting need a person signed in to the web app, whatever the key's scopes.
        (await writer.PutAsJsonAsync($"/api/simulations/{simulation}/current", new { sourceCode = "x = 1" })).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await writer.PutAsJsonAsync($"/api/simulations/{simulation}/visibility", new { isPublic = true })).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await writer.DeleteAsync($"/api/simulations/{simulation}")).StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await ada.GetFromJsonAsync<JsonElement>($"/api/simulations/{simulation}")).GetProperty("isPublic").GetBoolean().Should().BeFalse();
    }

    [PostgresFact]
    public async Task TheRoleCapsTheScopes()
    {
        var runner = new FakeCloudRunner();
        await using var factory = OidcFactory(runner);
        var alice = factory.SignedIn("user|alice", TestClaims.Team("owner"));
        var simulation = (await (await alice.PostAsJsonAsync("/api/workspaces/lab/simulations", new { name = "Lab sim" }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        var veraAgent = KeyClient(factory, await KeyOfAMemberNowAViewerAsync(factory));

        (await veraAgent.GetAsync($"/api/simulations/{simulation}")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await veraAgent.PostAsJsonAsync($"/api/simulations/{simulation}/runs", new { })).StatusCode
            .Should().Be(HttpStatusCode.Forbidden, "a Viewer can't run, even with the run scope");
    }

    [PostgresFact]
    public async Task WithApiKeysSwitchedOff_NoneAreMade()
    {
        await using var factory = OidcFactory(settings: new() { ["Features:apiKeys"] = "false" });

        var client = factory.SignedIn("user|vera", TestClaims.Team("viewer"));

        var refused = await client.PostAsJsonAsync(Keys("lab"), new { name = "Denied", scopes = new[] { "read" } });

        refused.StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await refused.Content.ReadAsStringAsync()).Should().Contain("feature-disabled");
        (await client.GetAsync(Keys("lab"))).StatusCode.Should().Be(HttpStatusCode.OK, "the keys someone has can still be seen");
    }

    [PostgresFact]
    public async Task ViewersCanOnlyCreateReadKeys_AndRejoiningDoesNotReviveAKey()
    {
        await using var factory = OidcFactory();
        var vera = factory.SignedIn("user|vera", TestClaims.Team("viewer"));
        foreach (var scope in new[] { "run", "write" })
        {
            var refused = await vera.PostAsJsonAsync(Keys("lab"), new { name = "No", scopes = new[] { "read", scope } });
            refused.StatusCode.Should().Be(HttpStatusCode.UnprocessableEntity);
            (await refused.Content.ReadAsStringAsync()).Should().Contain("scope-not-allowed");
        }
        var agent = KeyClient(factory, await MakeKeyAsync(vera, ["read"], null, "lab"));
        (await agent.GetAsync("/api/workspaces")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await factory.SignedInLater("user|vera").GetAsync("/api/workspaces")).EnsureSuccessStatusCode();
        (await agent.GetAsync("/api/workspaces")).StatusCode.Should().Be(HttpStatusCode.Unauthorized, "she left the team");

        vera = OidcTestTokens.Client(factory,
            OidcTestTokens.Token("user|vera", TestClaims.Workspaces("user|vera", factory.Plan, TestClaims.Team("viewer")), DateTime.UtcNow.AddSeconds(4)));
        (await vera.GetAsync("/api/workspaces")).EnsureSuccessStatusCode();
        (await agent.GetAsync("/api/workspaces")).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        (await vera.GetFromJsonAsync<JsonElement>(Keys("lab"))).GetProperty("items").GetArrayLength().Should().Be(0, "leaving deleted it");
        var fresh = KeyClient(factory, await MakeKeyAsync(vera, ["read"], null, "lab"));
        (await fresh.GetAsync("/api/workspaces")).StatusCode.Should().Be(HttpStatusCode.OK);
    }

    [PostgresFact]
    public async Task WithoutMcp_TheApiStillAcceptsKeys()
    {
        await using var factory = new ChaoxApiFactory(new Dictionary<string, string?> { ["Features:mcp"] = "false" });
        var key = await MakeKeyAsync(factory.CreateClient(), "read");
        var reader = KeyClient(factory, key);
        (await reader.GetAsync("/api/workspaces")).StatusCode.Should().Be(HttpStatusCode.OK);
    }

    internal static ChaoxApiFactory OidcFactory(
        FakeCloudRunner? runner = null, Dictionary<string, string?>? settings = null, TimeProvider? time = null, InMemoryObjectStorage? storage = null)
    {
        var all = new Dictionary<string, string?>
        {
            ["CloudRunner:BaseUrl"] = "http://cloudrunner.test",
            ["Storage:Provider"] = "s3",
            ["Storage:Bucket"] = "chaox",
            ["Storage:S3:Endpoint"] = "http://127.0.0.1:1"
        };
        foreach (var (key, value) in settings ?? [])
            all[key] = value;
        return new ChaoxApiFactory(all, services =>
        {
            RunsApiTests.Replace(services, runner ?? new FakeCloudRunner(), storage ?? new InMemoryObjectStorage());
            if (time is not null)
            {
                services.AddSingleton(time);
            }
        });
    }

    internal static string Keys(string workspace) => $"/api/workspaces/{workspace}/api-keys";

    internal static async Task<string> MakeKeyAsync(HttpClient person, params string[] scopes) =>
        await MakeKeyAsync(person, scopes, null, null);

    internal static async Task<string> MakeKeyAsync(HttpClient person, string scope, int expiresInDays) =>
        await MakeKeyAsync(person, [scope], expiresInDays, null);

    internal static async Task<string> MakeKeyAsync(HttpClient person, string[] scopes, int? expiresInDays, string? workspace)
    {
        workspace ??= await person.PersonalSlugAsync();
        var response = await person.PostAsJsonAsync(Keys(workspace), new { name = "agent", scopes, expiresInDays });
        response.StatusCode.Should().Be(HttpStatusCode.Created);
        return (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("secret").GetString()!;
    }

    internal static HttpClient KeyClient(ChaoxApiFactory factory, string token)
    {
        var client = factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        return client;
    }

    /// <summary>A key Vera made with every scope as a Member of the Lab, where she is a Viewer now.</summary>
    internal static async Task<string> KeyOfAMemberNowAViewerAsync(ChaoxApiFactory factory)
    {
        var key = await MakeKeyAsync(factory.SignedIn("user|vera", TestClaims.Team("member")), ["read", "run", "write"], null, "lab");
        (await factory.SignedIn("user|vera", TestClaims.Team("viewer")).GetAsync("/api/workspaces")).EnsureSuccessStatusCode();
        return key;
    }

    private static async Task<IEnumerable<string?>> SlugsAsync(HttpClient client) =>
        (await client.GetFromJsonAsync<JsonElement>("/api/workspaces")).EnumerateArray().Select(w => w.GetProperty("slug").GetString());
}

/// <summary>A clock a test moves by hand.</summary>
public sealed class MutableTime(DateTimeOffset now) : TimeProvider
{
    public DateTimeOffset Now { get; set; } = now;

    public override DateTimeOffset GetUtcNow() => Now;
}
