using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Chaox.Application.Runs.Commands;
using Chaox.Domain.Runs;

namespace Chaox.Application.Runs;

/// <summary>The code of a run.</summary>
public static class RunCode
{
    /// <summary>Lowercase hex sha256 of the source as UTF-8 (what <c>run.json</c>'s <c>code_sha256</c> holds).</summary>
    public static string Sha256(string source) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(source)));

    public static string Sha256(ReadOnlySpan<byte> bytes) => Convert.ToHexStringLower(SHA256.HashData(bytes));
}

/// <summary>
/// The JSON a run carries: the parameter values a caller gives, and the <c>summary</c> and <c>error</c> the run reports.
/// Summaries and errors come from the user's code (through the cloudrunner, or an uploaded <c>run.json</c>), so they are
/// size-checked before they are stored; a summary that is too large is dropped and an error is replaced by its message.
/// </summary>
public static partial class RunJson
{
    /// <summary>Parameter values a run may be given, as JSON text.</summary>
    public const int MaxParamsLength = 16 * 1024;

    /// <summary>The most steps of a run that may have changes (the runtime's limit).</summary>
    public const int MaxChanges = 1000;

    /// <summary>A run's changes, as JSON text.</summary>
    public const int MaxChangesLength = 128 * 1024;

    /// <summary>A stored summary, as JSON text.</summary>
    public const int MaxSummaryLength = 64 * 1024;

    /// <summary>A stored error, as JSON text.</summary>
    public const int MaxErrorLength = 32 * 1024;

    private const int MaxErrorMessageLength = 4000;

    /// <summary>
    /// Checks parameter values: a JSON object (at most <see cref="MaxParamsLength"/> characters) whose values are
    /// numbers, booleans or text. Which names and values are allowed is the runtime's call (a run with bad values
    /// fails in its <c>params</c> phase). Returns the compact JSON, or null with the reason.
    /// </summary>
    public static string? NormalizeParams(JsonElement? value, out string? error)
    {
        error = null;
        if (value is null || value.Value.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
            return "{}";
        if (value.Value.ValueKind != JsonValueKind.Object)
        {
            error = "params must be a JSON object of parameter values.";
            return null;
        }
        foreach (var property in value.Value.EnumerateObject())
        {
            if (property.Value.ValueKind is not (JsonValueKind.Number or JsonValueKind.True or JsonValueKind.False or JsonValueKind.String))
            {
                error = $"Parameter '{property.Name}' must be a number, a boolean or text.";
                return null;
            }
        }
        var compact = JsonSerializer.Serialize(value.Value);
        if (compact.Length > MaxParamsLength)
        {
            error = $"params must be at most {MaxParamsLength} characters of JSON.";
            return null;
        }
        if (!IsReadable(compact))
        {
            error = "Each property name must occur only once.";
            return null;
        }
        return compact;
    }

    /// <summary>
    /// Checks a run's changes (<see cref="Run.ChangesJson"/>): a JSON list of <c>{"step": 120, "params": {"density": 0.6}}</c>,
    /// at most <see cref="MaxChanges"/> steps and <see cref="MaxChangesLength"/> characters. As with the parameter values,
    /// which parameters may change and to what is the runtime's call. Returns the compact JSON, or null: with the reason, or
    /// without one when there are no changes.
    /// </summary>
    public static string? NormalizeChanges(JsonElement? value, out string? error)
    {
        error = null;
        if (value is null || value.Value.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
            return null;
        if (value.Value.ValueKind != JsonValueKind.Array)
        {
            error = "changes must be a JSON list of changes, each with a step and params.";
            return null;
        }
        var steps = new HashSet<int>();
        foreach (var change in value.Value.EnumerateArray())
        {
            if (change.ValueKind != JsonValueKind.Object || change.EnumerateObject().Any(p => p.Name is not ("step" or "params")) ||
                !change.TryGetProperty("params", out var values) || values.ValueKind != JsonValueKind.Object ||
                !values.EnumerateObject().Any() || !change.TryGetProperty("step", out var at))
            {
                error = "Each change needs a step and params, the new values by name.";
                return null;
            }
            if (at.ValueKind != JsonValueKind.Number || !at.TryGetInt32(out var step) || step is < 1 or > CreateRunCommandValidator.MaxSteps)
            {
                error = $"A change's step must be a whole number from 1 to {CreateRunCommandValidator.MaxSteps}.";
                return null;
            }
            if (NormalizeParams(values, out var reason) is null)
            {
                error = $"The change at step {step}: {reason}";
                return null;
            }
            steps.Add(step);
        }
        if (steps.Count == 0)
            return null;
        if (steps.Count > MaxChanges)
        {
            error = $"A run can change at {MaxChanges} steps at most.";
            return null;
        }
        var compact = JsonSerializer.Serialize(value.Value);
        if (compact.Length > MaxChangesLength)
        {
            error = $"changes must be at most {MaxChangesLength} characters of JSON.";
            return null;
        }
        if (!IsReadable(compact))
        {
            error = "Each property name must occur only once.";
            return null;
        }
        return compact;
    }

    /// <summary>
    /// The values a run used: those it was given, then the ones its <c>run.json</c> has for parameters left at their
    /// defaults. The given ones stand whatever the recording says, and a recording's that aren't valid are ignored.
    /// </summary>
    public static string WithRecordedParams(string given, JsonElement? recorded)
    {
        if (NormalizeParams(recorded, out _) is not { } normalized)
            return given;
        var values = JsonNode.Parse(given)!.AsObject();
        foreach (var (name, value) in JsonNode.Parse(normalized)!.AsObject())
            values.TryAdd(name, value?.DeepClone());
        var merged = values.ToJsonString();
        return merged.Length <= MaxParamsLength ? merged : given;
    }

    /// <summary>
    /// How everything is read that a run wrote. The runtime never repeats a name in an object, but code can go around it,
    /// and a <see cref="JsonObject"/> with a repeated name throws only when something looks into it.
    /// </summary>
    public static readonly JsonDocumentOptions Written = new() { AllowDuplicateProperties = false };

    /// <summary>A run's summary, stored when it is a JSON object within <see cref="MaxSummaryLength"/>.</summary>
    public static string? Summary(JsonElement? value)
    {
        if (value is not { ValueKind: JsonValueKind.Object } summary)
            return null;
        var json = JsonSerializer.Serialize(summary);
        return json.Length <= MaxSummaryLength && IsReadable(json) ? json : null;
    }

    /// <summary>
    /// A run's error as a JSON object: the C1 error object when it fits, else its message only. Text becomes
    /// <c>{"message": ...}</c>.
    /// </summary>
    public static string? Error(JsonElement? value)
    {
        switch (value?.ValueKind)
        {
            case JsonValueKind.Object:
                var json = JsonSerializer.Serialize(value.Value);
                if (json.Length <= MaxErrorLength && IsReadable(json))
                    return json;
                var message = value.Value.TryGetProperty("message", out var m) && m.ValueKind == JsonValueKind.String
                    ? m.GetString()
                    : "The run failed; its error was too large to keep.";
                return ErrorMessage(message ?? string.Empty);
            case JsonValueKind.String:
                return ErrorMessage(value.Value.GetString() ?? string.Empty);
            default:
                return null;
        }
    }

    /// <summary><c>{"message": ...}</c> for an error the API itself reports (or one cut down to its message).</summary>
    public static string ErrorMessage(string message) =>
        new JsonObject
        {
            ["message"] = message.Length <= MaxErrorMessageLength ? message : message[..MaxErrorMessageLength]
        }.ToJsonString();

    private static bool IsReadable(string json)
    {
        try
        {
            using var document = JsonDocument.Parse(json, Written);
            return true;
        }
        catch (JsonException)
        {
            return false;
        }
    }

    /// <summary>Stored JSON back as an element for responses (null for null or unreadable text).</summary>
    public static JsonElement? Element(string? json)
    {
        if (string.IsNullOrEmpty(json))
            return null;
        try
        {
            using var document = JsonDocument.Parse(json);
            return document.RootElement.Clone();
        }
        catch (JsonException)
        {
            return null;
        }
    }

    /// <summary>A runtime version as the runtime reports it (<c>0.3.0</c>, <c>0.3.0rc1</c>, <c>0.0.0-dev</c>).</summary>
    public static bool IsRuntimeVersion(string? value) => value is not null && RuntimeVersionPattern().IsMatch(value);

    [GeneratedRegex(@"\A[0-9A-Za-z][0-9A-Za-z.+-]{0,31}\z")]
    private static partial Regex RuntimeVersionPattern();
}
