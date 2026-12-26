using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.TestSupport;
using FluentAssertions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Mcp;

/// <summary>
/// <c>/mcp</c> over HTTP (Streamable HTTP, stateless) with an API key: the handshake, the tools exactly as
/// <c>shared/mcp/tools.json</c> lists them, the resources (the MCP App player page and the guide), switching it off and
/// rate limits.
/// </summary>
public class McpEndpointTests
{
    [PostgresFact]
    public async Task Initialize_NamesTheServer_AndReturnsTheContractsInstructions()
    {
        await using var factory = McpFactory();
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());

        var result = await mcp.InitializeAsync();

        result["serverInfo"]!["name"]!.GetValue<string>().Should().Be("chaox");
        result["serverInfo"]!["icons"]![0]!["src"]!.GetValue<string>().Should().StartWith("data:image/jpeg;base64,", "Claude shows only an icon that comes with the answer");
        result["instructions"]!.GetValue<string>().Should().Be(McpRpc.Contract.Value.Instructions);
        result["capabilities"]!["tools"].Should().NotBeNull();
        result["capabilities"]!["resources"].Should().NotBeNull();
    }

    [PostgresFact]
    public async Task ToolsList_IsExactlyTheContractsTools()
    {
        await using var factory = McpFactory();
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());

        var tools = (await mcp.ResultAsync("tools/list"))["tools"]!.AsArray();

        var contract = McpRpc.Contract.Value.Contract["tools"]!.AsArray();
        tools.Count.Should().Be(contract.Count);
        for (var i = 0; i < contract.Count; i++)
            JsonNode.DeepEquals(tools[i], contract[i]).Should().BeTrue(
                $"tool {contract[i]!["name"]} should be served exactly as tools.json has it:\n{tools[i]!.ToJsonString()}");
    }

    [PostgresFact]
    public async Task ResourcesList_HasThePlayerAndTheGuide()
    {
        await using var factory = McpFactory();
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());

        var resources = (await mcp.ResultAsync("resources/list"))["resources"]!.AsArray();

        foreach (var expected in McpRpc.Contract.Value.Resources)
            resources.Should().Contain(r => JsonNode.DeepEquals(r, expected), $"{expected["uri"]} is in the contract");
    }

    [PostgresFact]
    public async Task ThePlayerResource_IsAnMcpAppPage_LoadingThePlayerFromThisServer()
    {
        await using var factory = McpFactory(new() { ["App:PublicUrl"] = "https://chaox.example.com" });
        var mcp = await McpRpc.WithKeyAsync(Client(factory, "https://chaox.example.com"));

        var contents = (await mcp.ResultAsync("resources/read", new JsonObject { ["uri"] = "ui://chaox/player" }))["contents"]!.AsArray();

        var page = contents.Single()!.AsObject();
        page["uri"]!.GetValue<string>().Should().Be("ui://chaox/player");
        page["mimeType"]!.GetValue<string>().Should().Be("text/html;profile=mcp-app");
        page["text"]!.GetValue<string>().Should().StartWith("<!doctype html>")
            .And.Contain("<script type=\"module\" src=\"https://chaox.example.com/player/mcp-app.js\"></script>");
        var csp = page["_meta"]!["ui"]!["csp"]!;
        JsonNode.DeepEquals(csp["resourceDomains"], new JsonArray("https://chaox.example.com")).Should().BeTrue();
        JsonNode.DeepEquals(csp["connectDomains"], new JsonArray("https://chaox.example.com")).Should().BeTrue();
    }

    [PostgresFact]
    public async Task ThePlayerResource_LoadsThePlayerFromItsOwnOrigin_WhenItHasOne()
    {
        await using var factory = McpFactory(new()
        {
            ["App:PublicUrl"] = "https://chaox.example.com",
            ["App:PlayerOrigin"] = "https://player.chaox-content.example"
        });
        var mcp = await McpRpc.WithKeyAsync(Client(factory, "https://chaox.example.com"));

        var page = (await mcp.ResultAsync("resources/read", new JsonObject { ["uri"] = "ui://chaox/player" }))["contents"]!
            .AsArray().Single()!.AsObject();

        page["text"]!.GetValue<string>()
            .Should().Contain("<script type=\"module\" src=\"https://player.chaox-content.example/player/mcp-app.js\"></script>");
        var csp = page["_meta"]!["ui"]!["csp"]!;
        JsonNode.DeepEquals(csp["resourceDomains"], new JsonArray("https://chaox.example.com", "https://player.chaox-content.example"))
            .Should().BeTrue();
        JsonNode.DeepEquals(csp["connectDomains"], new JsonArray("https://chaox.example.com")).Should().BeTrue("recordings come from the API");
    }

    [PostgresTheory]
    [InlineData("chaox://guide", "overview")]
    [InlineData("chaox://guide/channels", "channels")]
    [InlineData("chaox://guide/running", "running")]
    public async Task GuideResources_AreTheGuidesTopics(string uri, string topic)
    {
        await using var factory = McpFactory();
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());

        var contents = (await mcp.ResultAsync("resources/read", new JsonObject { ["uri"] = uri }))["contents"]!.AsArray();

        contents.Single()!["mimeType"]!.GetValue<string>().Should().Be("text/markdown");
        contents.Single()!["text"]!.GetValue<string>().Should().Be(McpRpc.Contract.Value.Topic(topic));
    }

    [PostgresFact]
    public async Task AnUnknownResource_IsAJsonRpcError()
    {
        await using var factory = McpFactory();
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());

        var response = await mcp.SendAsync("resources/read", new JsonObject { ["uri"] = "chaox://guide/nope" });

        response["error"]!["code"]!.GetValue<int>().Should().Be(-32002);
    }

    [PostgresFact]
    public async Task AnUnknownTool_IsAToolError_NotAJsonRpcError()
    {
        await using var factory = McpFactory();
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());

        var error = await mcp.ErrorAsync("get_guide", new { topic = "everything" });

        error["code"]!.GetValue<string>().Should().Be("invalid-input");
        error["message"]!.GetValue<string>().Should().StartWith("input.topic: must be one of");
        var unknown = await mcp.CallAsync("delete_everything");
        unknown["isError"]!.GetValue<bool>().Should().BeTrue();
        unknown["structuredContent"]!["error"]!["code"]!.GetValue<string>().Should().Be("invalid-input");
    }

    [PostgresFact]
    public async Task McpOff_Is404_AndTheConfigSaysSo()
    {
        await using var factory = McpFactory(new() { ["Features:mcp"] = "false" });
        var client = factory.CreateClient();

        (await factory.Anonymous().PostAsJsonAsync("/mcp", new { })).StatusCode.Should().Be(HttpStatusCode.NotFound);
        var config = await client.GetFromJsonAsync<JsonElement>("/api/config");
        config.GetProperty("customization").GetProperty("features").GetProperty("mcp").GetBoolean().Should().BeFalse();
    }

    [PostgresFact]
    public async Task Requests_AreRateLimited()
    {
        await using var factory = McpFactory(new() { ["RateLimits:Agent"] = "2" });
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());
        var message = new JsonObject { ["jsonrpc"] = "2.0", ["id"] = 1, ["method"] = "tools/list" };

        (await mcp.PostAsync(message)).StatusCode.Should().Be(HttpStatusCode.OK);
        (await mcp.PostAsync(message)).StatusCode.Should().Be(HttpStatusCode.OK);
        (await mcp.PostAsync(message)).StatusCode.Should().Be(HttpStatusCode.TooManyRequests);
    }

    [PostgresFact]
    public async Task RunsAndChecks_AreRateLimitedPerPerson_AsAToolError()
    {
        await using var factory = McpFactory();
        var mcp = await McpRpc.WithKeyAsync(factory.CreateClient());

        await UseUpRunningToolsAsync(mcp);
        var error = await mcp.ErrorAsync("check_simulation", new { code = McpTools.Source });

        error["code"]!.GetValue<string>().Should().Be("unavailable");
        error["message"]!.GetValue<string>().Should().Contain("Too many runs and checks");
        error["detail"]!["retry_after_seconds"]!.GetValue<int>().Should().BePositive();
        await mcp.StructuredAsync("get_guide", new { topic = "rules" });
    }

    /// <summary>As many calls as one person has in a minute for the tools that run code.</summary>
    internal static async Task UseUpRunningToolsAsync(McpRpc mcp)
    {
        while ((await mcp.CallAsync("check_simulation", new { code = McpTools.Source }))["isError"]?.GetValue<bool>() is not true) ;
    }

    internal static ChaoxApiFactory McpFactory(
        Dictionary<string, string?>? settings = null, FakeCloudRunner? runner = null, InMemoryObjectStorage? storage = null) =>
        RunsApiTests.Factory(runner ?? new FakeCloudRunner(), settings, storage);

    internal static HttpClient Client(ChaoxApiFactory factory, string baseAddress) =>
        factory.CreateDefaultClient(new Uri(baseAddress));
}
