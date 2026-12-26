using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Application.Agents;
using Chaox.Domain.Users;
using Jagveer.Platform.Runtime.Tools;

namespace Chaox.Api.IntegrationTests.TestSupport;

/// <summary>
/// A raw JSON-RPC client for <c>/mcp</c> (Streamable HTTP): it posts one message and reads the answer, whether the
/// server sent JSON or a server-sent event stream. Raw on purpose, so tests see the exact JSON a client gets.
/// </summary>
public sealed class McpRpc(HttpClient client, string path = "/mcp", string? key = null)
{
    private int _id;

    /// <summary>As this person's agent: with an API key for their Personal workspace that may do everything a key may.</summary>
    public static async Task<McpRpc> WithKeyAsync(HttpClient person) =>
        new(person, key: await ApiKeyTests.MakeKeyAsync(person, AgentScopes.Read, AgentScopes.Run, AgentScopes.Write));

    public HttpClient Http => client;

    /// <summary>Posts a message; the response is left for the caller to read.</summary>
    public Task<HttpResponseMessage> PostAsync(JsonObject message, Action<HttpRequestMessage>? configure = null) =>
        PostAsync(message.ToJsonString(), configure);

    /// <summary>Posts a message exactly as written; the response is left for the caller to read.</summary>
    public Task<HttpResponseMessage> PostAsync(string message, Action<HttpRequestMessage>? configure = null)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, path)
        {
            Content = new StringContent(message, Encoding.UTF8, "application/json")
        };
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("text/event-stream"));
        if (key is not null)
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", key);
        configure?.Invoke(request);
        return client.SendAsync(request);
    }

    /// <summary>A request; returns the whole JSON-RPC response (with <c>result</c> or <c>error</c>).</summary>
    public async Task<JsonObject> SendAsync(string method, JsonObject? parameters = null)
    {
        var id = Interlocked.Increment(ref _id);
        var message = new JsonObject { ["jsonrpc"] = "2.0", ["id"] = id, ["method"] = method };
        if (parameters is not null)
            message["params"] = parameters;
        using var response = await PostAsync(message);
        if (response.StatusCode != HttpStatusCode.OK)
            throw new HttpRequestException($"{method}: {(int)response.StatusCode} {await response.Content.ReadAsStringAsync()}", null, response.StatusCode);
        return await ReadAsync(response, id);
    }

    /// <summary>A request whose answer must be a result; returns <c>result</c>.</summary>
    public async Task<JsonObject> ResultAsync(string method, JsonObject? parameters = null)
    {
        var response = await SendAsync(method, parameters);
        if (response["error"] is { } error)
            throw new InvalidOperationException($"{method} answered a JSON-RPC error: {error.ToJsonString()}");
        return response["result"]!.AsObject();
    }

    public Task<JsonObject> InitializeAsync() => ResultAsync("initialize", new JsonObject
    {
        ["protocolVersion"] = "2025-06-18",
        ["capabilities"] = new JsonObject(),
        ["clientInfo"] = new JsonObject { ["name"] = "chaox-tests", ["version"] = "1.0" }
    });

    /// <summary><c>tools/call</c>; returns the CallToolResult.</summary>
    public Task<JsonObject> CallAsync(string tool, object? arguments = null) => ResultAsync("tools/call", new JsonObject
    {
        ["name"] = tool,
        ["arguments"] = arguments is null ? new JsonObject() : JsonSerializer.SerializeToNode(arguments)
    });

    /// <summary>A tool's <c>structuredContent</c>, after checking it isn't an error and matches the tool's outputSchema.</summary>
    public async Task<JsonObject> StructuredAsync(string tool, object? arguments = null)
    {
        var result = await CallAsync(tool, arguments);
        var structured = result["structuredContent"]!.AsObject();
        if (result["isError"] is JsonValue isError && isError.GetValue<bool>())
            throw new InvalidOperationException($"{tool} answered a tool error: {structured.ToJsonString()}");
        AssertMatchesOutputSchema(tool, structured);
        if (result["content"]?[0]?["type"]?.GetValue<string>() != "text")
            throw new InvalidOperationException($"{tool} has no text content.");
        return structured;
    }

    /// <summary>A tool's text content, after the checks of <see cref="StructuredAsync"/>; with its structuredContent.</summary>
    public async Task<(JsonObject Structured, string Text)> TextAsync(string tool, object? arguments = null)
    {
        var result = await CallAsync(tool, arguments);
        var structured = result["structuredContent"]!.AsObject();
        if (result["isError"] is JsonValue isError && isError.GetValue<bool>())
            throw new InvalidOperationException($"{tool} answered a tool error: {structured.ToJsonString()}");
        AssertMatchesOutputSchema(tool, structured);
        var content = result["content"]!.AsArray();
        if (content.Count != 1 || content[0]?["type"]?.GetValue<string>() != "text")
            throw new InvalidOperationException($"{tool} should have one text content block.");
        return (structured, content[0]!["text"]!.GetValue<string>());
    }

    /// <summary>A tool error's <c>error</c> object (code, message, detail?, links?), checked against the output schema.</summary>
    public async Task<JsonObject> ErrorAsync(string tool, object? arguments = null)
    {
        var result = await CallAsync(tool, arguments);
        if (result["isError"] is not JsonValue isError || !isError.GetValue<bool>())
            throw new InvalidOperationException($"{tool} should have failed: {result.ToJsonString()}");
        var structured = result["structuredContent"]!.AsObject();
        AssertMatchesOutputSchema(tool, structured);
        var error = structured["error"]!.AsObject();
        if (result["content"]?[0]?["text"]?.GetValue<string>() != error["message"]!.GetValue<string>())
            throw new InvalidOperationException($"{tool}: the text content should be the error's message.");
        return error;
    }

    public static void AssertMatchesOutputSchema(string tool, JsonObject structured)
    {
        var schema = Contract.Value.Tool(tool)!["outputSchema"]!.AsObject();
        if (ToolSchema.FindError(JsonSerializer.SerializeToElement(structured), JsonSerializer.SerializeToElement(schema)) is { } problems)
            throw new InvalidOperationException($"{tool}'s result doesn't match its outputSchema: {problems}\n{structured.ToJsonString()}");
    }

    public static readonly Lazy<AgentContent> Contract = new(() => new AgentContent());

    private static async Task<JsonObject> ReadAsync(HttpResponseMessage response, int id)
    {
        var body = await response.Content.ReadAsStringAsync();
        if (response.Content.Headers.ContentType?.MediaType == "text/event-stream")
        {
            foreach (var line in body.Split('\n'))
            {
                if (!line.StartsWith("data:", StringComparison.Ordinal))
                    continue;
                if (JsonNode.Parse(line[5..].Trim()) is JsonObject message && (int?)message["id"] == id)
                    return message;
            }
            throw new InvalidOperationException($"No response with id {id} in the event stream: {body}");
        }
        return JsonNode.Parse(body)!.AsObject();
    }
}
