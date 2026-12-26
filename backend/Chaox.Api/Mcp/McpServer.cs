using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Api.Auth;
using Chaox.Api.Middleware;
using Chaox.Application.Agents;
using Chaox.Application.Common;
using Chaox.Application.ComputeReviews;
using Chaox.Domain.Runs;
using Chaox.Domain.Users;
using Chaox.Domain.Workspaces;
using Chaox.Infrastructure.Simulations;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Runtime.Accounts;
using Jagveer.Platform.Runtime.SignIn;
using Jagveer.Platform.Runtime.Tools;
using Microsoft.Extensions.Options;
using ModelContextProtocol;
using ModelContextProtocol.Protocol;
using ModelContextProtocol.Server;

namespace Chaox.Api.Mcp;

/// <summary>
/// The hosted MCP server (docs/CONTRACTS.md C12, C13): <c>/mcp</c>, Streamable HTTP and stateless (any replica answers
/// any request), on the official C# SDK. Developers get <c>shared/mcp/tools.json</c> via <see cref="ChaoxTools"/>.
/// A delegated grant uses the narrower, per-workspace <see cref="ConnectorTools"/> catalog. Resources: the inline
/// player (<c>ui://chaox/player</c>, an MCP App) and the guide (<c>chaox://guide</c>, <c>chaox://guide/{topic}</c>).
/// </summary>
public static class McpServer
{
    public const string PlayerUri = "ui://chaox/player";
    public const string PlayerMimeType = "text/html;profile=mcp-app";
    public const string GuideUri = "chaox://guide";

    /// <summary>Registers the tool layer and the SDK's server with the contract's handlers.</summary>
    public static IServiceCollection AddChaoxMcp(this IServiceCollection services, InstanceConfiguration instance, bool execution)
    {
        services.AddSingleton<RunningToolLimiter>();
        services.AddScoped<IConnectionVerifier, ConnectorAccess>();

        // The tool layer (also for the in-app agent, in process).
        var content = AgentContent.Default;
        services.AddSingleton(content);
        services.AddScoped<RecordingFiles>();
        services.AddScoped<RunResults>();
        services.AddSingleton<RunResultCache>();
        services.AddScoped<RunDataExports>();
        services.AddScoped<ChaoxTools>();
        services.AddScoped<ConnectorTools>();
        services.AddScoped<ComputeReviewAccess>();
        services.AddHostedService<ComputeReviewCleanup>();

        var tools = content.Tools.Select(t => t.Deserialize<Tool>(McpJsonUtilities.DefaultOptions)!).ToList();
        // A deployment that runs nothing doesn't offer it. What is running can still be cancelled.
        if (!execution)
            tools.RemoveAll(t => t.Name is "run_simulation" or "check_simulation" or "sweep");
        var resources = content.Resources.Select(r => r.Deserialize<Resource>(McpJsonUtilities.DefaultOptions)!).ToList();

        services.AddServerInfo("Chaox", instance).AddMcpServer(options => options.ServerInstructions = content.Instructions)
            .WithHttpTransport(transport =>
            {
                transport.Stateless = true;
                transport.ConfigureSessionOptions = (http, options, _) =>
                {
                    if (http.User.IsConnection()) options.ServerInstructions = ConnectorTools.Instructions;
                    return Task.CompletedTask;
                };
            })
            .WithListToolsHandler((context, _) =>
            {
                var http = HttpOf(context.Services);
                return ValueTask.FromResult(new ListToolsResult
                {
                    Tools = http.Features.Get<ConnectorGrant>() is { } grant
                        ? ConnectorTools.Visible(grant)
                        : tools.Where(tool => http.User.HasScope(ChaoxTools.ScopeOf(tool.Name))).ToList()
                });
            })
            .WithCallToolHandler(CallToolAsync)
            .WithListResourcesHandler((_, _) => ValueTask.FromResult(new ListResourcesResult { Resources = resources }))
            .WithReadResourceHandler(ReadResourceAsync);
        return services;
    }

    /// <summary>
    /// The largest <c>/mcp</c> request: 8 MiB, a little above the largest valid call, <c>put_data_file</c> with 5 MiB of
    /// content (about 7 MB of base64 in its JSON), so content over the tool's limit is answered as a <c>too-large</c>
    /// tool error rather than cut off (only text that JSON escaping more than half again as long is refused with 413).
    /// </summary>
    public const long MaxRequestBytes = 8 * 1024 * 1024;

    /// <summary>
    /// <c>/mcp</c>, for API keys and connected assistants. How an assistant finds Accounts to connect comes with
    /// <c>MapConnections()</c>.
    /// </summary>
    public static void MapChaoxMcp(this WebApplication app) =>
        app.MapMcp("/mcp").WithRequestBodyLimit(MaxRequestBytes).ForAgents().WithTags("MCP");

    private static async ValueTask<CallToolResult> CallToolAsync(RequestContext<CallToolRequestParams> context, CancellationToken cancellationToken)
    {
        var services = context.Services ?? throw new InvalidOperationException("The MCP request has no services.");
        var name = context.Params?.Name ?? string.Empty;
        // Code over 256 KiB is refused before the arguments are copied (the body itself is at most MaxRequestBytes, 8 MiB).
        if (context.Params?.Arguments?.TryGetValue("code", out var code) == true && code.ValueKind == JsonValueKind.String &&
            code.GetString() is { } source && !Chaox.Application.Simulations.SimulationSourceLimits.IsWithinLimit(source))
        {
            var tooLarge = ToolResult.Error(new ToolErrorException(ToolErrorCodes.TooLarge,
                $"code is {System.Text.Encoding.UTF8.GetByteCount(source)} bytes; at most {Chaox.Application.Simulations.SimulationSourceLimits.MaxSourceBytes}."));
            return Result(tooLarge);
        }
        var arguments = context.Params?.Arguments is { } given
            ? JsonSerializer.SerializeToNode(given, McpJsonUtilities.DefaultOptions) as JsonObject
            : null;

        var http = HttpOf(services);
        if (http.Features.Get<ConnectorGrant>() is { } grant)
            return await services.GetRequiredService<ConnectorTools>().CallAsync(grant, name, arguments ?? new(), cancellationToken);

        var person = await Caller.BindAsync(http) ?? throw new InvalidOperationException("The MCP request has no caller.");
        var id = http.User.AgentWorkspaceId();
        var memberships = await services.GetRequiredService<IWorkspaceRepository>().ListForUserAsync(person.Id, cancellationToken);
        if (memberships.FirstOrDefault(m => m.Workspace.ExternalId == id) is not { } membership)
            return Result(ToolResult.Error(ToolErrorException.Forbidden("You are no longer a member of the workspace this API key is for.")));
        if (ChaoxTools.RunningTools.Contains(name) && !services.GetRequiredService<RunningToolLimiter>().TryAcquire(person.Id, out var retryAfter))
        {
            var seconds = Math.Max(1, (int)Math.Ceiling(retryAfter.TotalSeconds));
            return Result(ToolResult.Error(new ToolErrorException(ToolErrorCodes.Unavailable,
                $"Too many runs and checks this minute. Try again in {seconds} s.", new JsonObject { ["retry_after_seconds"] = seconds })));
        }
        var scopes = AgentScopes.All.Where(http.User.HasScope).ToHashSet(StringComparer.Ordinal);
        var caller = new ToolCaller(person.Id, scopes, membership.Workspace.Id, RunOrigin.Mcp);
        return Result(await services.GetRequiredService<ChaoxTools>().CallAsync(name, arguments, caller, cancellationToken));
    }

    private static HttpContext HttpOf(IServiceProvider? services) =>
        services?.GetRequiredService<IHttpContextAccessor>().HttpContext ?? throw new InvalidOperationException("The MCP request has no HTTP request.");

    private static CallToolResult Result(ToolResult result) => new()
    {
        Content = [new TextContentBlock { Text = result.Text }],
        StructuredContent = JsonSerializer.SerializeToElement(result.StructuredContent),
        IsError = result.IsError ? true : null
    };

    private static ValueTask<ReadResourceResult> ReadResourceAsync(RequestContext<ReadResourceRequestParams> context, CancellationToken cancellationToken)
    {
        var services = context.Services ?? throw new InvalidOperationException("The MCP request has no services.");
        var uri = context.Params?.Uri ?? string.Empty;
        var content = services.GetRequiredService<AgentContent>();

        if (uri == PlayerUri)
        {
            var origin = services.GetRequiredService<AppInstance>().PublicUrl;
            var options = services.GetRequiredService<IOptions<PlayerOptions>>().Value;
            var origins = options.OwnOrigin is { } player ? new[] { origin, player } : [origin];
            return ValueTask.FromResult(new ReadResourceResult
            {
                Contents =
                [
                    new TextResourceContents
                    {
                        Uri = PlayerUri,
                        MimeType = PlayerMimeType,
                        Text = PlayerPage(options.PageUrl(origin)),
                        // MCP Apps: the host lets the page load its script from the player page's origin, and fetch
                        // recordings at this server's origin only.
                        Meta = new JsonObject
                        {
                            ["openai/widgetDomain"] = origin,
                            ["openai/widgetDescription"] = "Replay a saved simulation and inspect its recorded metrics.",
                            ["openai/widgetCSP"] = new JsonObject
                            {
                                ["resource_domains"] = JsonSerializer.SerializeToNode(origins),
                                ["connect_domains"] = new JsonArray(origin)
                            },
                            ["ui"] = new JsonObject
                            {
                                ["domain"] = origin,
                                ["csp"] = new JsonObject
                                {
                                    ["resourceDomains"] = JsonSerializer.SerializeToNode(origins),
                                    ["connectDomains"] = new JsonArray(origin)
                                },
                                ["prefersBorder"] = true
                            }
                        }
                    }
                ]
            });
        }

        var topic = uri == GuideUri ? AgentContent.OverviewTopic
            : uri.StartsWith(GuideUri + "/", StringComparison.Ordinal) ? uri[(GuideUri.Length + 1)..] : null;
        if (topic is not null && content.Topic(topic) is { } text)
        {
            return ValueTask.FromResult(new ReadResourceResult
            {
                Contents = [new TextResourceContents { Uri = uri, MimeType = "text/markdown", Text = text }]
            });
        }

        throw new McpProtocolException($"There is no resource {uri}.", McpErrorCode.ResourceNotFound);
    }

    /// <summary>
    /// The MCP App page (C13, C14): it loads the inline player's script from this server's player page
    /// (<c>{player URL}mcp-app.js</c>: <c>{App:PublicUrl}/player/</c>, or <c>{App:PlayerOrigin}/player/</c>; built from
    /// <c>sandbox/</c>), which mounts into <c>#app</c>, talks to the host and replays runs. The same markup as the local
    /// server's self-contained page.
    /// </summary>
    public static string PlayerPage(string playerUrl)
    {
        var script = System.Net.WebUtility.HtmlEncode(playerUrl.TrimEnd('/') + "/mcp-app.js");
        return $"""
            <!doctype html>
            <html lang="en" data-theme="dark">
            <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <title>Chaox player</title>
            <script type="module" src="{script}"></script>
            </head>
            <body>
            <main id="app"></main>
            </body>
            </html>

            """;
    }
}
