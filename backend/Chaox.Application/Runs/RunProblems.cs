using Chaox.Application.Common;
using Jagveer.Platform.Contracts.Problems;

namespace Chaox.Application.Runs;

/// <summary>
/// A cancel could not stop a server run (the cloudrunner failed or could not be reached), so the run was left as it
/// was, which is still true. Retrying the cancel is safe. 503 <see cref="ProblemCode"/>.
/// </summary>
public sealed class RunNotStoppedException(Guid runId, Exception innerException) : TemporarilyUnavailableException(
    ProblemCode,
    "Run not stopped",
    "The run could not be stopped, so it is still running. Try again in a moment.",
    innerException)
{
    public const string ProblemCode = "run-not-stopped";

    public Guid RunId { get; } = runId;
}

/// <summary>
/// The cloudrunner failed or could not be reached for a request that changes nothing until it succeeds (a check).
/// 503 <see cref="ProblemCode"/>.
/// </summary>
public sealed class CloudRunnerUnavailableException(string message, Exception? innerException = null) : TemporarilyUnavailableException(
    ProblemCode,
    "Server runs unavailable",
    "The server that runs simulations didn't answer. Try again in a moment.",
    innerException)
{
    public const string ProblemCode = "cloud-runner-unavailable";

    /// <summary>What went wrong, for the log (never shown to users).</summary>
    public string Reason { get; } = message;
}

/// <summary>
/// The cloudrunner had no place for a check in time (its 429): the person's own checks, or everybody's, take what there
/// is. 503 <see cref="ProblemCode"/> and a short <c>Retry-After</c>.
/// </summary>
public sealed class CheckBusyException() : TemporarilyUnavailableException(
    ProblemCode,
    "Checks busy",
    "The server is running as many checks as it can. Try again in a few seconds.",
    retryAfter: TimeSpan.FromSeconds(5))
{
    public const string ProblemCode = "checks-busy";
}

/// <summary>
/// The person's checks ran for as long as the cloudrunner lets one person's in an hour (its 429 <c>check-time-used</c>).
/// Checks aren't metered, so this is what keeps them from being used as free runs. 429 <see cref="ProblemCode"/>, with
/// when there is time again as <c>Retry-After</c>.
/// </summary>
public sealed class CheckTimeUsedException : ProblemException
{
    public const string ProblemCode = "check-time-used";

    public CheckTimeUsedException(TimeSpan wait) : base(
        ProblemCode, 429, "Check time used",
        "Your checks have run for as long as they can for now. Try again in a few minutes, or start a run.") =>
        RetryAfter = wait;
}

/// <summary>
/// The cloudrunner couldn't start a check in time (its 503 <c>check-not-started</c>): no room for its pod yet, say,
/// while a node is being added. The code never ran, so this is no verdict on it. 503
/// <see cref="ProblemCode"/>.
/// </summary>
public sealed class CheckNotStartedException() : TemporarilyUnavailableException(
    ProblemCode,
    "Check not started",
    "The server couldn't start the check in time, so the code didn't run. Try again in a minute.",
    retryAfter: TimeSpan.FromSeconds(30))
{
    public const string ProblemCode = "check-not-started";
}

/// <summary>
/// A check took longer than the cloudrunner allows once it had started (its 504): the simulation's import,
/// <c>setup</c> and first step are too slow, or never finish. The check endpoints answer this as a failed C5 result.
/// </summary>
public sealed class CheckTimedOutException() : Exception("The check took longer than the server allows.");

/// <summary>409 <c>run-not-ended</c>: a run can only be deleted once it has ended (cancel it first).</summary>
public sealed class RunNotEndedException() : ProblemException(
    "run-not-ended", 409, "Run still active",
    "This run hasn't ended. Cancel it first, then delete it.");

/// <summary>400 <c>invalid-recording</c>: an uploaded browser run isn't a C4 recording the API accepts.</summary>
public sealed class InvalidRecordingException(string detail) : ProblemException(
    "invalid-recording", 400, "Invalid recording",
    detail);

/// <summary>413 <c>recording-too-large</c>: an uploaded recording passes <c>Runs:Upload</c>'s limits.</summary>
public sealed class RecordingTooLargeException : ProblemException
{
    public RecordingTooLargeException(string detail, long maxBytes)
        : base("recording-too-large", 413, "Recording too large", detail)
    {
        Extensions = new Dictionary<string, object?> { ["maxBytes"] = maxBytes };
    }
}

/// <summary>
/// Something was not deleted because the usage of some of its ended server runs could not be settled with the usage meter
/// yet (Accounts is unreachable). Their rows hold what is still to be committed or released, so nothing was deleted; the
/// delete can be retried. 503 <see cref="ProblemCode"/>.
/// </summary>
public sealed class RunUsageNotSettledException(IReadOnlyList<Guid> runIds) : TemporarilyUnavailableException(
    ProblemCode,
    "Not deleted",
    "The usage of these runs can't be settled right now, so nothing was deleted. Try again in a minute.",
    retryAfter: TimeSpan.FromSeconds(30))
{
    public const string ProblemCode = "run-usage-not-settled";

    public IReadOnlyList<Guid> RunIds { get; } = runIds;
}

/// <summary>
/// A run (or a simulation's runs) was not deleted because its recording could not be deleted from object storage. The
/// record stays so nothing is left that no one could delete; the delete can be retried. 503 <see cref="ProblemCode"/>.
/// </summary>
public sealed class RecordingNotDeletedException(IReadOnlyList<Guid> runIds) : TemporarilyUnavailableException(
    ProblemCode,
    "Not deleted",
    runIds.Count == 1
        ? "The run's recording couldn't be deleted from storage right now, so the run was kept. Try again in a moment."
        : $"The recordings of {runIds.Count} runs couldn't be deleted from storage right now, so they were kept. Try again in a moment.")
{
    public const string ProblemCode = "recording-not-deleted";

    public IReadOnlyList<Guid> RunIds { get; } = runIds;
}
