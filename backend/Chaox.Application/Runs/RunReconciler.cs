using Chaox.Application.Runs.Services;
using Chaox.Application.Storage;
using Chaox.Domain.Runs;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Application.Runs;

/// <summary>What became of a status report applied to a run.</summary>
public enum RunReportOutcome
{
    /// <summary>The report changed the run.</summary>
    Applied,

    /// <summary>The report was valid but changed nothing (repeated, late or out of order).</summary>
    Ignored,

    /// <summary>The report names an unknown status, or output outside the run's location; nothing changed.</summary>
    Rejected
}

/// <summary>What <see cref="RunReconciler.ReconcileAsync"/> found.</summary>
public enum RunReconcileResult
{
    /// <summary>The run hasn't ended.</summary>
    Active,

    /// <summary>The run has ended (now or before).</summary>
    Ended,

    /// <summary>
    /// The cloudrunner couldn't be asked (it failed, timed out or couldn't be reached); the run was only checked
    /// against its deadlines, and may have ended by them.
    /// </summary>
    Unanswered
}

/// <summary>
/// Brings a server run up to date with the cloudrunner: applies a status report (a callback, or the answer to
/// <c>GET /run/{id}</c>), and, for the status poller and a quick run's wait, asks for one and ends runs the
/// cloudrunner lost or that outlived their limits.
/// </summary>
public sealed class RunReconciler(
    ICloudRunnerService cloudRunner,
    RunTransitions transitions,
    IOptions<StorageOptions> storageOptions,
    TimeProvider time,
    ILogger<RunReconciler> logger)
{
    /// <summary>
    /// Applies a report to the run as it is when saved. Reports only move a run forward: a report for an ended run, or
    /// <c>running</c> after it ended, changes nothing, so repeated and out-of-order callbacks are harmless.
    /// </summary>
    public async Task<RunReportOutcome> ApplyAsync(Run run, RunStatusReport report, CancellationToken cancellationToken)
    {
        if (!RunStatusExtensions.TryParseWire(report.Status, out var status))
        {
            logger.LogWarning("Run {RunId}: the cloudrunner reported an unknown status {Status}", run.Id, report.Status);
            return RunReportOutcome.Rejected;
        }

        var storage = storageOptions.Value;
        if (status.HasRecording() && !RunFiles.IsRunOutput(report.OutputUri, run.Id, storage))
        {
            logger.LogWarning("Run {RunId}: the cloudrunner reported output {OutputUri} outside the run's location", run.Id, report.OutputUri);
            return RunReportOutcome.Rejected;
        }

        bool applied;
        switch (status)
        {
            case RunStatus.Queued:
                // The cloudrunner has it: proof of submission, should the submitter's own mark be lost.
                applied = await transitions.TryApplyAsync(run, r => r.MarkSubmitted(), cancellationToken);
                break;
            case RunStatus.Running:
                applied = await transitions.TryApplyAsync(run, r => r.MarkRunning(report.StartedAt?.ToUniversalTime()), cancellationToken);
                break;
            default:
                // Only a run that recorded something reports where (a failed run whose code didn't load has none).
                var outputUri = status.HasRecording() && report.OutputUri is { Length: > 0 } given ? given.TrimEnd('/') : null;
                var end = new RunEndReport(
                    status,
                    report.StepsCompleted,
                    report.StartedAt?.ToUniversalTime(),
                    report.ReportedDurationSeconds,
                    outputUri,
                    RunJson.Summary(report.Summary),
                    RunJson.Error(report.Error));
                // Billed by the run time the cloudrunner reports, not by when its report arrived.
                applied = await transitions.TryApplyAsync(
                    run, r => r.End(end), cancellationToken, new RunUsageReport(report.ReportedDurationSeconds, report.CpuMillicores));
                break;
        }

        return applied ? RunReportOutcome.Applied : RunReportOutcome.Ignored;
    }

    /// <summary>
    /// Asks the cloudrunner about a run that hasn't ended and applies the answer; ends it with an error when it was
    /// never submitted, the cloudrunner lost it, it waited too long for capacity, or it ran past its time limit.
    /// </summary>
    /// <param name="cancellationToken">For everything, including the work that follows a save (settling the run's usage,
    /// reading its <c>run.json</c>, stopping it on the cloudrunner), which must not be cut off half way.</param>
    /// <param name="statusRequestToken">
    /// Also cancels the request to the cloudrunner, before anything is saved (the status poller's time budget). A
    /// cancelled request ends the call with <see cref="OperationCanceledException"/> and changes nothing.
    /// </param>
    public async Task<RunReconcileResult> ReconcileAsync(
        Run run, CancellationToken cancellationToken, CancellationToken statusRequestToken = default)
    {
        if (run.Status.IsTerminal())
            return RunReconcileResult.Ended;

        var now = time.GetUtcNow().UtcDateTime;
        if (run.SubmittedAtUtc is null)
        {
            if (now - run.CreatedAtUtc > RunPolling.SubmissionTimeout)
            {
                logger.LogWarning("Run {RunId} was never submitted; ending it", run.Id);
                await ErrorAsync(run, r => r.Status == RunStatus.Queued && r.SubmittedAtUtc is null,
                    "The run could not be started on the server.", cancellationToken);
            }
            return Result(run);
        }

        RunStatusReport? report = null;
        var answered = true;
        try
        {
            using var ask = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, statusRequestToken);
            report = await cloudRunner.GetRunStatusAsync(run.Id, ask.Token);
        }
        catch (CloudRunnerUnavailableException ex)
        {
            answered = false;
            logger.LogWarning("Couldn't ask the cloudrunner about run {RunId}: {Reason}", run.Id, ex.Reason);
        }

        if (report is not null)
        {
            if (await ApplyAsync(run, report, cancellationToken) == RunReportOutcome.Rejected)
            {
                // A misconfigured cloudrunner (another bucket) or an unknown status: asking again won't change it.
                await ErrorAsync(run, r => !r.Status.IsTerminal(),
                    "The server reported this run's result in a way the API can't accept.", cancellationToken);
            }
            if (run.Status.IsTerminal())
                return RunReconcileResult.Ended;
        }
        else if (answered && now - run.SubmittedAtUtc.Value > RunPolling.NotFoundGrace)
        {
            logger.LogWarning("The cloudrunner doesn't know run {RunId} any more; ending it", run.Id);
            await ErrorAsync(run, r => !r.Status.IsTerminal(), "The server lost track of this run.", cancellationToken);
            return Result(run);
        }

        if (run.Status == RunStatus.Queued && now - run.SubmittedAtUtc.Value > RunPolling.QueueTimeout)
        {
            logger.LogWarning("Run {RunId} waited more than {Timeout} for the server to start it; ending it", run.Id, RunPolling.QueueTimeout);
            await ErrorAsync(run, r => r.Status == RunStatus.Queued,
                "The server was too busy to start this run. Try again later.", cancellationToken);
        }
        else if (run.Status == RunStatus.Running && run.StartedAtUtc is { } started &&
                 now - started > TimeSpan.FromSeconds(run.TimeLimitSeconds) + RunPolling.TimeoutGracePeriod)
        {
            logger.LogWarning("Run {RunId} is still running past its time limit of {Seconds} s; ending it", run.Id, run.TimeLimitSeconds);
            await ErrorAsync(run, r => r.Status == RunStatus.Running,
                $"The run didn't stop at its time limit of {run.TimeLimitSeconds} seconds.", cancellationToken);
        }

        return answered ? Result(run) : RunReconcileResult.Unanswered;
    }

    private static RunReconcileResult Result(Run run) =>
        run.Status.IsTerminal() ? RunReconcileResult.Ended : RunReconcileResult.Active;

    /// <summary>Ends the run with an error if <paramref name="condition"/> still holds when saved, and stops it.</summary>
    private async Task ErrorAsync(Run run, Func<Run, bool> condition, string message, CancellationToken cancellationToken)
    {
        if (await transitions.TryApplyAsync(run, r => condition(r) && r.MarkError(RunJson.ErrorMessage(message)), cancellationToken))
            await cloudRunner.TryCancelRunAsync(run.Id, logger, cancellationToken);
    }
}
