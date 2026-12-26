using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.IntegrationTests.TestSupport;
using FluentAssertions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Mcp;

/// <summary>
/// Who may use <c>/mcp</c> (C13): an API key, scoped and capped by the role; anything else gets 401. Connections made
/// through Accounts are <see cref="ConnectorTests"/>.
/// </summary>
public class McpAuthTests
{
    private static readonly JsonObject ToolsList = new() { ["jsonrpc"] = "2.0", ["id"] = 1, ["method"] = "tools/list" };

    [PostgresFact]
    public async Task AKey_RespectsPermissionsAndRevocation()
    {
        await using var factory = McpEndpointTests.McpFactory();
        var person = factory.CreateClient();
        var token = await ApiKeyTests.MakeKeyAsync(person, "read");
        var agent = new McpRpc(ApiKeyTests.KeyClient(factory, token));

        await agent.StructuredAsync("get_guide");
        (await agent.ErrorAsync("save_simulation", new { code = McpTools.Source, name = "No" }))["code"]!
            .GetValue<string>().Should().Be("forbidden");
        var keys = ApiKeyTests.Keys(await person.PersonalSlugAsync());
        var key = (await person.GetFromJsonAsync<JsonElement>(keys)).GetProperty("items").EnumerateArray().Single();
        (await person.DeleteAsync($"{keys}/{key.GetProperty("id").GetGuid()}")).EnsureSuccessStatusCode();
        using var refused = await agent.PostAsync(ToolsList);
        refused.StatusCode.Should().Be(HttpStatusCode.Unauthorized);
    }

    [PostgresTheory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task SaveSimulation_OnlyChecksCodeWithRunPermission(bool canRun)
    {
        var runner = new FakeCloudRunner();
        await using var factory = McpEndpointTests.McpFactory(runner: runner);
        var person = factory.CreateClient();
        var token = canRun
            ? await ApiKeyTests.MakeKeyAsync(person, "read", "write", "run")
            : await ApiKeyTests.MakeKeyAsync(person, "read", "write");
        var agent = new McpRpc(ApiKeyTests.KeyClient(factory, token));

        var created = await agent.StructuredAsync("save_simulation", new { code = McpTools.Source, name = "Walk" });
        var id = created["simulation_id"]!.GetValue<string>();
        var code = McpTools.Source + "\n# revised";
        var (updated, message) = await agent.TextAsync("save_simulation", new { simulation_id = id, code, name = "Walk" });

        var saved = await person.GetFromJsonAsync<JsonElement>($"/api/simulations/{id}");
        saved.GetProperty("currentSourceCode").GetString().Should().Be(code);
        created["params_schema"]!.AsArray().Count.Should().Be(canRun ? 1 : 0);
        updated["params_schema"]!.AsArray().Count.Should().Be(canRun ? 1 : 0);
        if (canRun)
            runner.Checks.Select(request => request.Source).Should().Equal(McpTools.Source, code);
        else
        {
            runner.Checks.Should().BeEmpty();
            message.Should().Contain("without a server check");
        }
        runner.Submissions.Should().Be(0);
    }

    [PostgresFact]
    public async Task AKey_UsesTheTools_WithinItsScopes()
    {
        await using var factory = Factory();
        var ada = factory.SignedIn("user|ada");
        var reader = Mcp(factory, await ApiKeyTests.MakeKeyAsync(ada, "read"));
        var full = Mcp(factory, await ApiKeyTests.MakeKeyAsync(ada, "read", "run", "write"));

        var visible = (await reader.ResultAsync("tools/list"))["tools"]!.AsArray().Select(tool => tool!["name"]!.GetValue<string>());
        visible.Should().BeEquivalentTo(new[] { "get_guide", "search_examples", "get_run", "get_run_data", "compare_runs", "inspect_metric",
            "list_simulations", "get_simulation", "get_sweep", "get_data_file" });
        (await full.ResultAsync("tools/list"))["tools"]!.AsArray().Should().HaveCount(McpRpc.Contract.Value.Tools.Count);
        await reader.StructuredAsync("get_guide");
        var noRun = await reader.ErrorAsync("run_simulation", new { code = McpTools.Source });
        var noWrite = await reader.ErrorAsync("save_simulation", new { code = McpTools.Source, name = "x" });
        var noSweep = await reader.ErrorAsync("sweep", new { code = McpTools.Source, axes = new { n = new[] { 1, 2 } } });
        var noSuchSweep = await reader.ErrorAsync("get_sweep", new { sweep_id = Guid.NewGuid().ToString() });
        var saved = await full.StructuredAsync("save_simulation", new { code = McpTools.Source, name = "Agent's" });
        var listed = await reader.StructuredAsync("list_simulations");
        var sid = saved["simulation_id"]!.GetValue<string>();
        var noPut = await reader.ErrorAsync("put_data_file", new { simulation_id = sid, name = "a.csv", text = "a\n" });
        var noDelete = await reader.ErrorAsync("delete_data_file", new { simulation_id = sid, name = "a.csv" });
        await full.StructuredAsync("put_data_file", new { simulation_id = sid, name = "a.csv", text = "a\n" });
        (await reader.StructuredAsync("get_data_file", new { simulation_id = sid, name = "a.csv" }))["text"]!.GetValue<string>().Should().Be("a\n");

        noRun["code"]!.GetValue<string>().Should().Be("forbidden");
        noRun["message"]!.GetValue<string>().Should().Contain("'run' scope");
        noWrite["message"]!.GetValue<string>().Should().Contain("'write' scope");
        noSweep["message"]!.GetValue<string>().Should().Contain("'run' scope", "sweep runs code");
        noPut["message"]!.GetValue<string>().Should().Contain("'write' scope");
        noDelete["message"]!.GetValue<string>().Should().Contain("'write' scope");
        noSuchSweep["code"]!.GetValue<string>().Should().Be("not-found", "get_sweep only needs read");
        listed["simulations"]![0]!["id"]!.GetValue<string>().Should().Be(saved["simulation_id"]!.GetValue<string>());
    }

    [PostgresFact]
    public async Task AnExpiredKey_Is401_WithTheInvalidTokenError()
    {
        var time = new MutableTime(DateTimeOffset.UtcNow.AddHours(1));
        await using var factory = Factory(time: time);
        var ada = factory.SignedIn("user|ada");
        var token = await ApiKeyTests.MakeKeyAsync(ada, "read", expiresInDays: 1);
        var mcp = Mcp(factory, token);
        (await mcp.PostAsync(ToolsList)).StatusCode.Should().Be(HttpStatusCode.OK);

        time.Now = time.Now.AddDays(2);
        using var expired = await mcp.PostAsync(ToolsList);

        expired.StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        expired.Headers.WwwAuthenticate.ToString().Should().Contain("error=\"invalid_token\"");
    }

    [PostgresFact]
    public async Task WithoutConnections_OnlyKeysWork_AndNoMetadataIsPublished()
    {
        await using var factory = Factory(new() { ["Features:connectors"] = "false" });
        var ada = factory.SignedIn("user|ada");
        var client = McpEndpointTests.Client(factory, "https://chaox.example.com");
        client.DefaultRequestHeaders.Authorization = null;

        using var anonymous = await new McpRpc(client).PostAsync(ToolsList);
        using var webApp = await Mcp(factory, OidcTestTokens.Token("user|ada")).PostAsync(ToolsList);
        using var token = await Mcp(factory, await ApiKeyTests.MakeKeyAsync(ada, "read")).PostAsync(ToolsList);

        anonymous.StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        anonymous.Headers.WwwAuthenticate.ToString().Should().Be("Bearer");
        webApp.StatusCode.Should().Be(HttpStatusCode.Unauthorized, "the web app's token isn't for /mcp");
        token.StatusCode.Should().Be(HttpStatusCode.OK);
        (await client.GetAsync("/.well-known/oauth-protected-resource/mcp")).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [PostgresFact]
    public async Task ATokenForOneWorkspace_ActsOnlyThere()
    {
        await using var factory = Factory();
        var alice = factory.SignedIn("user|alice", TestClaims.Team("owner"));
        const string personal = "alice";
        const string team = "lab";
        var inTeam = (await (await alice.PostAsJsonAsync($"/api/workspaces/{team}/simulations", new { name = "Team sim", sourceCode = McpTools.Source }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        var inPersonal = (await (await alice.PostAsJsonAsync($"/api/workspaces/{personal}/simulations", new { name = "Mine", sourceCode = McpTools.Source }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        var token = await ApiKeyTests.MakeKeyAsync(alice, ["read", "run", "write"], null, team);
        var mcp = Mcp(factory, token);

        var listed = await mcp.StructuredAsync("list_simulations");
        var otherWorkspace = await mcp.ErrorAsync("list_simulations", new { workspace = personal });
        var otherSimulation = await mcp.ErrorAsync("get_simulation", new { simulation_id = inPersonal });
        var saved = await mcp.StructuredAsync("save_simulation", new { code = McpTools.Source, name = "Lands in the team" });
        var savedThere = await alice.GetFromJsonAsync<JsonElement>($"/api/simulations/{saved["simulation_id"]}");

        listed["simulations"]!.AsArray().Select(s => s!["id"]!.GetValue<string>()).Should().Equal(inTeam);
        otherWorkspace["code"]!.GetValue<string>().Should().Be("forbidden");
        otherWorkspace["message"]!.GetValue<string>().Should().Contain($"only act in workspace {team}");
        otherSimulation["code"]!.GetValue<string>().Should().Be("not-found", "outside its workspace the token sees what anyone sees");
        savedThere.GetProperty("workspaceSlug").GetString().Should().Be(team);
    }

    [PostgresFact]
    public async Task AViewersToken_CantRunOrSave_EvenWithTheScopes()
    {
        await using var factory = Factory();
        var alice = factory.SignedIn("user|alice", TestClaims.Team("owner"));
        var simulation = (await (await alice.PostAsJsonAsync("/api/workspaces/lab/simulations", new { name = "Lab sim", sourceCode = McpTools.Source }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        var mcp = Mcp(factory, await ApiKeyTests.KeyOfAMemberNowAViewerAsync(factory));

        var read = await mcp.StructuredAsync("get_simulation", new { simulation_id = simulation });
        var run = await mcp.ErrorAsync("run_simulation", new { simulation_id = simulation });
        var scratch = await mcp.ErrorAsync("run_simulation", new { code = McpTools.Source });
        var save = await mcp.ErrorAsync("save_simulation", new { code = McpTools.Source, name = "x" });

        read["name"]!.GetValue<string>().Should().Be("Lab sim");
        run["code"]!.GetValue<string>().Should().Be("forbidden");
        scratch["code"]!.GetValue<string>().Should().Be("forbidden");
        save["code"]!.GetValue<string>().Should().Be("forbidden");
    }

    internal static ChaoxApiFactory Factory(Dictionary<string, string?>? settings = null, TimeProvider? time = null)
    {
        var all = new Dictionary<string, string?> { ["App:PublicUrl"] = "https://chaox.example.com" };
        foreach (var (key, value) in settings ?? [])
            all[key] = value;
        return ApiKeyTests.OidcFactory(settings: all, time: time);
    }

    internal static McpRpc Mcp(ChaoxApiFactory factory, string bearer)
    {
        var client = McpEndpointTests.Client(factory, "https://chaox.example.com");
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", bearer);
        return new McpRpc(client);
    }
}
