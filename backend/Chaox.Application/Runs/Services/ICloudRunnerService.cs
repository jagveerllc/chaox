using System.Text.Json;
using Chaox.Domain.Runs;
using Jagveer.Platform.Contracts.Problems;

namespace Chaox.Application.Runs.Services;

/// <summary>
/// The cloudrunner's API (docs/CONTRACTS.md, C10): checks, and server runs it executes in the <c>runtime</c> image.
/// Every request is signed with <c>CallbackAuth:SharedSecret</c>.
/// </summary>
public interface ICloudRunnerService
{
    /// <summary><c>POST /check</c>: load the source, run <c>setup</c> and one step, and return the C5 result.</summary>
    /// <exception cref="CheckBusyException">The cloudrunner has no place for the check in time (429).</exception>
    /// <exception cref="CheckTimeUsedException">The person's checks used up their time (429 <c>check-time-used</c>).</exception>
    /// <exception cref="CheckTimedOutException">The check took longer than the cloudrunner allows (504).</exception>
    /// <exception cref="CloudRunnerUnavailableException">The cloudrunner failed or couldn't be reached.</exception>
    Task<CheckResult> CheckAsync(CheckRequest request, CancellationToken cancellationToken = default);

    /// <summary><c>POST /run</c>. A 409 (the id exists: an earlier attempt created it) counts as submitted.</summary>
    Task<RunSubmissionResult> SubmitRunAsync(RunSubmission request, CancellationToken cancellationToken = default);

    /// <summary><c>GET /run/{id}</c>. Null when the cloudrunner doesn't know the run (404).</summary>
    /// <exception cref="CloudRunnerUnavailableException">Any other failure.</exception>
    Task<RunStatusReport?> GetRunStatusAsync(Guid runId, CancellationToken cancellationToken = default);

    /// <summary>
    /// <c>DELETE /run/{id}</c>: stops the run (200 with its final status, or 204), or finds nothing to stop (404). No
    /// callback follows.
    /// </summary>
    /// <returns>
    /// The run's final status as the cloudrunner answered it: <c>canceled</c> (with when it started and how long it ran,
    /// if it had started), or how it ended if it ended first. Null without one (204, 404, or an answer that can't be read).
    /// </returns>
    /// <exception cref="CloudRunnerUnavailableException">The run may still be running.</exception>
    Task<RunStatusReport?> CancelRunAsync(Guid runId, CancellationToken cancellationToken = default);
}

/// <summary>C10 <c>POST /check</c> body. <paramref name="Data"/>: the data files the check gets (C16), none when empty.</summary>
/// <param name="PersonId">Who asked for it: the cloudrunner shares its places and its time out by person.</param>
/// <param name="Static">Only read the source: none of it runs (C5).</param>
public sealed record CheckRequest(
    Guid CheckId, Guid PersonId, string Source, string? ParamsJson = null, long? Seed = null, IReadOnlyList<RunDataFile>? Data = null,
    bool Static = false);

/// <summary>
/// One data file a check or run gets (C16 <c>data</c>): its name, size and sha256, and its object's key in the bucket,
/// <c>simulations/{simulationId}/data/{sha256}</c>. The run pod fetches it through the cloudrunner and checks both.
/// </summary>
public sealed record RunDataFile(string Name, long Size, string Sha256, string Key);

/// <summary>
/// A C5 check result, as the cloudrunner returned it (a JSON object, passed on to the client unchanged), with the
/// fields the API reads.
/// </summary>
public sealed class CheckResult
{
    public CheckResult(JsonElement json)
    {
        if (json.ValueKind != JsonValueKind.Object)
            throw new ArgumentException("A check result must be a JSON object.", nameof(json));
        Json = json.Clone();
    }

    public JsonElement Json { get; }

    public bool Ok => Json.TryGetProperty("ok", out var ok) && ok.ValueKind == JsonValueKind.True;

    /// <summary>The <c>params</c> array (ParamJSON), when the result has one.</summary>
    public JsonElement? Params =>
        Json.TryGetProperty("params", out var value) && value.ValueKind == JsonValueKind.Array ? value : null;

    /// <summary>The runtime version (<c>chaox</c>, as in <c>run.json</c>), when the cloudrunner reports it.</summary>
    public string? RuntimeVersion =>
        Json.TryGetProperty("chaox", out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;
}

/// <summary>C10 <c>POST /run</c> body (RunRequest).</summary>
/// <param name="Steps">Null: the simulation's <c>cx.settings</c>.</param>
/// <param name="Dt">Null: the simulation's <c>cx.settings</c>.</param>
/// <param name="CallbackUrl">A path appended to the cloudrunner's <c>CALLBACK_BASE_URL</c> (which ends in <c>/api</c>).</param>
/// <param name="Data">The data files of the version it runs (C16); none for a scratch run.</param>
public sealed record RunSubmission(
    Guid RunId,
    RunKind Kind,
    string Source,
    string ParamsJson,
    long Seed,
    int? Steps,
    double? Dt,
    int? RecordEvery,
    int MaxFrames,
    int TimeLimitSeconds,
    int CpuMillicores,
    int MemoryMb,
    string OutputPath,
    string CallbackUrl,
    IReadOnlyList<RunDataFile>? Data = null,
    string? ChangesJson = null);

/// <param name="Accepted">The cloudrunner has the run (202, or 409 for one an earlier attempt created).</param>
/// <param name="Message">Why it didn't, for the run's error.</param>
public sealed record RunSubmissionResult(bool Accepted, string? Message = null);

/// <summary>
/// C10 RunStatus: what <c>GET /run/{id}</c> answers and what a callback carries. <see cref="Summary"/> and
/// <see cref="Error"/> come from the user's code; they are size-checked before they are stored.
/// </summary>
public sealed record RunStatusReport(
    Guid RunId,
    string Status,
    int StepsCompleted = 0,
    DateTime? StartedAt = null,
    DateTime? CompletedAt = null,
    double? DurationSeconds = null,
    int? CpuMillicores = null,
    string? OutputUri = null,
    JsonElement? Summary = null,
    JsonElement? Error = null)
{
    /// <summary>
    /// How long the run ran by the cloudrunner's clock: <see cref="DurationSeconds"/>, else <c>completedAt -
    /// startedAt</c>; null when it said neither. Charged runs are billed by it.
    /// </summary>
    public double? ReportedDurationSeconds =>
        DurationSeconds is { } seconds
            ? Math.Max(0, seconds)
            : StartedAt is { } started && CompletedAt is { } completed
                ? Math.Max(0, (completed - started).TotalSeconds)
                : null;
}
