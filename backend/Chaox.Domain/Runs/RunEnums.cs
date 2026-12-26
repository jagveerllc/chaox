namespace Chaox.Domain.Runs;

/// <summary>Where a run executed and how long the caller waits for it.</summary>
public enum RunKind
{
    /// <summary>A short server run (seconds); the API waits for it before answering.</summary>
    Quick = 0,

    /// <summary>A longer server run with the resources the caller asked for; the API answers at once.</summary>
    Batch = 1,

    /// <summary>A run that ran in the browser and whose recording was uploaded. Never metered.</summary>
    Browser = 2
}

/// <summary>Who started a run.</summary>
public enum RunOrigin
{
    /// <summary>A person, through the web app or the API.</summary>
    Web = 0,

    /// <summary>An agent through MCP.</summary>
    Mcp = 1,

    /// <summary>The in-app AI.</summary>
    Ai = 2
}

/// <summary>
/// A run's status, as the cloudrunner reports it (docs/CONTRACTS.md, C10). Statuses only move forward: Queued, then
/// Running, then one of the five terminal ones.
/// </summary>
public enum RunStatus
{
    /// <summary>Created and waiting for the cloudrunner to start it.</summary>
    Queued = 0,

    /// <summary>The simulation is running.</summary>
    Running = 1,

    /// <summary>Ran every step (or <c>done()</c> stopped it). Has a recording.</summary>
    Completed = 2,

    /// <summary>Stopped at its time limit, keeping what it had. Has a recording.</summary>
    TimeLimit = 3,

    /// <summary>The simulation raised (the error says where). Has a recording up to that point.</summary>
    Failed = 4,

    /// <summary>Cancelled by a person.</summary>
    Canceled = 5,

    /// <summary>
    /// Ended without a result. Either the code caused it: a limit stopped it (the error's <c>phase</c> is <c>limit</c>:
    /// out of memory, a step that wouldn't stop at the time limit, an oversized recording) or it ended its own process
    /// (<c>code</c>: it exited, killed itself or crashed, or removed its recording); or the infrastructure failed (not
    /// submitted, refused, lost, evicted, a broken image). No recording.
    /// </summary>
    Error = 6
}

public static class RunStatusExtensions
{
    public static bool IsTerminal(this RunStatus status) => status >= RunStatus.Completed;

    /// <summary>The ends that leave a C4 recording under the run's output prefix.</summary>
    public static bool HasRecording(this RunStatus status) =>
        status is RunStatus.Completed or RunStatus.TimeLimit or RunStatus.Failed;


    /// <summary>The wire name (<c>time_limit</c>, ...), as in C10 and C11.</summary>
    public static string ToWire(this RunStatus status) => status switch
    {
        RunStatus.Queued => "queued",
        RunStatus.Running => "running",
        RunStatus.Completed => "completed",
        RunStatus.TimeLimit => "time_limit",
        RunStatus.Failed => "failed",
        RunStatus.Canceled => "canceled",
        RunStatus.Error => "error",
        _ => throw new ArgumentOutOfRangeException(nameof(status), status, null)
    };

    /// <summary>Parses a wire name (case-insensitive). False for anything else.</summary>
    public static bool TryParseWire(string? value, out RunStatus status)
    {
        switch (value?.Trim().ToLowerInvariant())
        {
            case "queued": status = RunStatus.Queued; return true;
            case "running": status = RunStatus.Running; return true;
            case "completed": status = RunStatus.Completed; return true;
            case "time_limit": status = RunStatus.TimeLimit; return true;
            case "failed": status = RunStatus.Failed; return true;
            case "canceled": status = RunStatus.Canceled; return true;
            case "error": status = RunStatus.Error; return true;
            default: status = default; return false;
        }
    }

    public static string ToWire(this RunKind kind) => kind switch
    {
        RunKind.Quick => "quick",
        RunKind.Batch => "batch",
        RunKind.Browser => "browser",
        _ => throw new ArgumentOutOfRangeException(nameof(kind), kind, null)
    };

    public static string ToWire(this RunOrigin origin) => origin switch
    {
        RunOrigin.Web => "web",
        RunOrigin.Mcp => "mcp",
        RunOrigin.Ai => "ai",
        _ => throw new ArgumentOutOfRangeException(nameof(origin), origin, null)
    };

    /// <summary>Parses a kind's wire name (case-insensitive). False for anything else.</summary>
    public static bool TryParseKind(string? value, out RunKind kind)
    {
        switch (value?.Trim().ToLowerInvariant())
        {
            case "quick": kind = RunKind.Quick; return true;
            case "batch": kind = RunKind.Batch; return true;
            case "browser": kind = RunKind.Browser; return true;
            default: kind = default; return false;
        }
    }

    /// <summary>Parses an origin's wire name (case-insensitive). False for anything else.</summary>
    public static bool TryParseOrigin(string? value, out RunOrigin origin)
    {
        switch (value?.Trim().ToLowerInvariant())
        {
            case "web": origin = RunOrigin.Web; return true;
            case "mcp": origin = RunOrigin.Mcp; return true;
            case "ai": origin = RunOrigin.Ai; return true;
            default: origin = default; return false;
        }
    }
}

/// <summary>Reads a run's error (<see cref="Run.ErrorJson"/>).</summary>
public static class RunErrors
{
    /// <summary>The <c>phase</c> of an error a limit caused: the user's code used up its memory, time or output.</summary>
    public const string LimitPhase = "limit";

    /// <summary>
    /// The <c>phase</c> of an error the user's code caused by ending its own process without a usable recording: it
    /// exited (any exit code, the runtime failing under it included), was killed by a signal, or removed or replaced its
    /// recording, after the worker started it.
    /// </summary>
    public const string CodePhase = "code";

    /// <summary>
    /// Whether <paramref name="errorJson"/> is an object whose <c>phase</c> says the user's code caused the error
    /// (<see cref="LimitPhase"/> or <see cref="CodePhase"/>): such an <c>error</c> end is charged like any run.
    /// </summary>
    public static bool IsCausedByCode(string? errorJson)
    {
        if (string.IsNullOrEmpty(errorJson))
            return false;
        try
        {
            using var document = System.Text.Json.JsonDocument.Parse(errorJson);
            return document.RootElement.ValueKind == System.Text.Json.JsonValueKind.Object &&
                   document.RootElement.TryGetProperty("phase", out var phase) &&
                   phase.ValueKind == System.Text.Json.JsonValueKind.String &&
                   phase.GetString() is LimitPhase or CodePhase;
        }
        catch (System.Text.Json.JsonException)
        {
            return false;
        }
    }
}
