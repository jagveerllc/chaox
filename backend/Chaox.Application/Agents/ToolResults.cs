using System.Text.Json.Nodes;
using Chaox.Application.Common;
using Chaox.Application.Entitlements;
using Chaox.Application.Usage;
using Chaox.Application.Workspaces;
using Chaox.Domain.Runs;
using Chaox.Domain.Users;
using FluentValidation;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Accounts;

namespace Chaox.Application.Agents;

/// <summary>
/// Who calls a tool, and what they may do. <see cref="Scopes"/> are an API key's (all three for anyone else); the
/// member's role caps them, as every command checks it. <see cref="WorkspaceId"/> is the one workspace they work in (the
/// key's, the assistant's, the editor's): content elsewhere is treated as if they weren't a member.
/// <see cref="Origin"/> is recorded on the runs they start (<c>mcp</c>, or <c>ai</c> for the in-app agent).
/// </summary>
public sealed record ToolCaller(Guid UserId, IReadOnlySet<string> Scopes, Guid WorkspaceId, RunOrigin Origin)
{
    public static IReadOnlySet<string> AllScopes { get; } = AgentScopes.All.ToHashSet(StringComparer.Ordinal);

    /// <summary>
    /// Told the id of each run <c>run_simulation</c> creates, as soon as it exists (before the call waits for it), so a
    /// caller can stop the runs it started when it goes away (the in-app agent does).
    /// </summary>
    public Action<Guid>? RunStarted { get; init; }

    /// <summary>Told the id of each sweep <c>sweep</c> creates, as soon as it exists, as <see cref="RunStarted"/> is of runs.</summary>
    public Action<Guid>? SweepStarted { get; init; }

    /// <summary>An editor approval covers exactly this many runs after schema validation. Never a tool argument.</summary>
    internal int? ApprovedSweepRuns { get; init; }

    /// <summary>The most <c>ai_tokens</c> that a run started here may use of the model (<see cref="Run.LlmTokenLimit"/>). Never a tool argument.</summary>
    internal long? RunLlmTokens { get; init; }

    /// <summary>A person with every scope (the in-app agent).</summary>
    public static ToolCaller Person(Guid userId, Guid workspaceId, RunOrigin origin) => new(userId, AllScopes, workspaceId, origin);
}

/// <summary>
/// A tool's answer (C12): <see cref="StructuredContent"/> matching the tool's <c>outputSchema</c>, and a short
/// <see cref="Text"/> for clients that don't read structured content (never recordings or signed links). An error is
/// a result too (<see cref="IsError"/>, <c>{"error": {code, message, detail?, links?}}</c>), so a model can read it.
/// </summary>
public sealed record ToolResult(JsonObject StructuredContent, string Text, bool IsError = false)
{
    public static ToolResult Error(ToolErrorException error) =>
        new(new JsonObject { ["error"] = error.ToJson() }, error.Message, IsError: true);
}

/// <summary>The C12 tool error codes.</summary>
public static class ToolErrorCodes
{
    public const string InvalidInput = "invalid-input";
    public const string NotFound = "not-found";
    public const string Forbidden = "forbidden";
    public const string FeatureNotIncluded = "feature-not-included";
    public const string LimitReached = "limit-reached";
    public const string UsageLimit = "usage-limit";
    public const string Unavailable = "unavailable";
    public const string TooLarge = "too-large";
    public const string SimulationError = "simulation-error";
}

/// <summary>A tool error, thrown inside the tool layer and returned as a result with <c>isError</c>.</summary>
public sealed class ToolErrorException(string code, string message, JsonNode? detail = null, IReadOnlyDictionary<string, string>? links = null)
    : Exception(message)
{
    public string Code { get; } = code;

    public JsonNode? Detail { get; } = detail;

    public IReadOnlyDictionary<string, string> Links { get; } = links ?? new Dictionary<string, string>();

    public JsonObject ToJson()
    {
        var error = new JsonObject { ["code"] = Code, ["message"] = Message };
        if (Detail is not null)
            error["detail"] = Detail.DeepClone();
        if (Links.Count > 0)
            error["links"] = new JsonObject(Links.Select(l => KeyValuePair.Create(l.Key, (JsonNode?)JsonValue.Create(l.Value))));
        return error;
    }

    public static ToolErrorException InvalidInput(string message, JsonNode? detail = null) => new(ToolErrorCodes.InvalidInput, message, detail);

    public static ToolErrorException NotFound(string message) => new(ToolErrorCodes.NotFound, message);

    public static ToolErrorException Forbidden(string message) => new(ToolErrorCodes.Forbidden, message);
}

/// <summary>
/// Maps what the commands and queries throw (RFC 9457 problems, validation, access) to C12 tool errors. Entitlement and
/// usage problems carry their links to Accounts (<c>links.upgrade</c>, <c>links.usage</c>).
/// </summary>
public static class ToolErrors
{
    public static ToolErrorException From(Exception exception, AccountLinks links) => exception switch
    {
        ToolErrorException tool => tool,
        ValidationException validation when validation.Errors.Any(e => e.ErrorCode == SimulationSourceLimitCode) =>
            new ToolErrorException(ToolErrorCodes.TooLarge, validation.Errors.First(e => e.ErrorCode == SimulationSourceLimitCode).ErrorMessage),
        ValidationException validation => ToolErrorException.InvalidInput(
            validation.Errors.Select(e => e.ErrorMessage).FirstOrDefault() ?? "The arguments aren't valid.",
            new JsonArray(validation.Errors.Select(e => (JsonNode?)JsonValue.Create(Field(e.PropertyName) + e.ErrorMessage)).ToArray())),
        LimitReachedException limit => new ToolErrorException(ToolErrorCodes.LimitReached, limit.Message, Detail(limit), links.For(limit)),
        FeatureNotIncludedException feature => new ToolErrorException(ToolErrorCodes.FeatureNotIncluded, feature.Message,
            new JsonObject { ["feature"] = feature.Feature }, links.For(feature)),
        UsageLimitException usage => new ToolErrorException(ToolErrorCodes.UsageLimit, usage.Message, links: links.For(usage)),
        DataFiles.DataFilesLimitException data => new ToolErrorException(ToolErrorCodes.LimitReached, data.Message,
            new JsonObject { ["limit"] = data.Limit, ["max"] = data.Max }),
        ServerRunsDisabledException disabled => new ToolErrorException(ToolErrorCodes.Unavailable,
            $"{disabled.Title}: this server doesn't run code. {disabled.Message}"),
        ProblemException { RetryAfter: { } wait } busy => new ToolErrorException(ToolErrorCodes.Unavailable,
            $"{busy.Message} (try again in {Seconds(wait)} s)",
            new JsonObject { ["code"] = busy.Code, ["retry_after_seconds"] = Seconds(wait) }),
        ProblemException { Status: 403 } problem => ToolErrorException.Forbidden(problem.Message),
        ProblemException { Status: 404 } problem => ToolErrorException.NotFound(problem.Message),
        ProblemException { Status: 413 } problem => new ToolErrorException(ToolErrorCodes.TooLarge, problem.Message),
        ProblemException { Status: >= 500 } problem => new ToolErrorException(ToolErrorCodes.Unavailable, problem.Message),
        ProblemException problem => ToolErrorException.InvalidInput(problem.Message),
        _ => new ToolErrorException(ToolErrorCodes.Unavailable, "Something went wrong on the server. Try again in a moment.")
    };

    /// <summary>The error code of the source size rule (<c>WithinSourceLimit</c>).</summary>
    public const string SimulationSourceLimitCode = "SimulationSourceTooLarge";

    private static string Field(string property) =>
        string.IsNullOrEmpty(property) ? string.Empty : $"{char.ToLowerInvariant(property[0])}{property[1..]}: ";

    private static int Seconds(TimeSpan wait) => Math.Max(1, (int)Math.Ceiling(wait.TotalSeconds));

    private static JsonObject Detail(LimitReachedException limit)
    {
        var detail = new JsonObject { ["limit"] = limit.Limit, ["max"] = limit.Max };
        if (limit.Extensions.GetValueOrDefault(WorkspacePlan.SweepIdExtension) is Guid sweep)
            detail["sweep_id"] = sweep.ToString("D");
        return detail;
    }
}

/// <summary>The addresses a problem names (<see cref="ProblemException.LinkKeys"/>), for answers that aren't problem details.</summary>
public static class ProblemLinks
{
    public static IReadOnlyDictionary<string, string> For(this AccountLinks links, ProblemException problem) =>
        problem.LinkKeys.Union(problem.Links.Keys)
            .Select(key => (key, url: problem.Links.GetValueOrDefault(key) ?? links.Find(key)))
            .Where(link => link.url is not null)
            .ToDictionary(link => link.key, link => link.url!, StringComparer.Ordinal);
}
