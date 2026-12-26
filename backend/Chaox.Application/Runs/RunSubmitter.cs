using Chaox.Application.Runs.Services;
using Chaox.Domain.Runs;
using Microsoft.Extensions.Logging;

namespace Chaox.Application.Runs;

public enum RunSubmitOutcome
{
    /// <summary>The cloudrunner has the run (or already finished it and reported so).</summary>
    Submitted,

    /// <summary>The cloudrunner didn't take the run; it ended with an error (unless it had ended meanwhile).</summary>
    SubmissionFailed,

    /// <summary>The run was cancelled or failed while it was being submitted; the run just created was stopped.</summary>
    EndedDuringSubmission,

    /// <summary>The run was deleted (with its simulation) while it was being submitted; the run just created was stopped.</summary>
    RunDeleted
}

/// <summary>
/// Hands a saved, Queued run to the cloudrunner, so that every interleaving with a cancel, a callback and the status
/// poller ends consistently. The run is visible to them from its first save, so after the cloudrunner accepted it the
/// run is marked submitted only if nobody ended it meanwhile; whoever ended it (a cancel, the poller) could not see
/// the cloudrunner's run, so the submitter stops it. A callback that already reported the run running or ended wins,
/// and nothing is stopped then. A repeated submission is harmless: the cloudrunner answers 409 for an id it has.
/// </summary>
/// <remarks>The run passed in is tracked and kept current: after the call its status is what the database says.</remarks>
public sealed class RunSubmitter(ICloudRunnerService cloudRunner, RunTransitions transitions, ILogger<RunSubmitter> logger)
{
    /// <param name="data">The data files the run gets (C16); null or empty for none.</param>
    public async Task<RunSubmitOutcome> SubmitAsync(
        Run run, string source, CancellationToken cancellationToken, IReadOnlyList<RunDataFile>? data = null)
    {
        RunSubmissionResult result;
        try
        {
            result = await cloudRunner.SubmitRunAsync(Submission(run, source, data), cancellationToken);
        }
        catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
        {
            // Including a timeout (TaskCanceledException without the caller cancelling).
            result = new RunSubmissionResult(false, ex.Message);
        }

        if (!result.Accepted)
        {
            logger.LogWarning("Run {RunId} could not be submitted: {Message}", run.Id, result.Message);
            await transitions.TryApplyAsync(
                run,
                r => r.Status == RunStatus.Queued && r.SubmittedAtUtc is null &&
                     r.MarkError(RunJson.ErrorMessage("The run could not be started on the server. Try again in a moment.")),
                cancellationToken);
            // A lost or timed-out response can hide a run that was created after all; nothing would ever report it.
            await cloudRunner.TryCancelRunAsync(run.Id, logger, cancellationToken);
            return RunSubmitOutcome.SubmissionFailed;
        }

        var marked = await transitions.ApplyAsync(run, r => r.MarkSubmitted(), cancellationToken);
        switch (marked)
        {
            case RunChangeResult.Saved:
                logger.LogInformation("Run {RunId} submitted", run.Id);
                return RunSubmitOutcome.Submitted;
            case RunChangeResult.RunDeleted:
                logger.LogWarning("Run {RunId} was deleted while it was submitted; stopping it", run.Id);
                await cloudRunner.TryCancelRunAsync(run.Id, logger, cancellationToken);
                return RunSubmitOutcome.RunDeleted;
        }

        // Not applicable: a callback already reported it running or ended (the cloudrunner's own word), or a person or
        // the poller ended it.
        if (!run.Status.IsTerminal() || run.Status.HasRecording())
            return RunSubmitOutcome.Submitted;

        logger.LogWarning("Run {RunId} became {Status} while it was submitted; stopping it", run.Id, run.Status);
        await cloudRunner.TryCancelRunAsync(run.Id, logger, cancellationToken);
        return RunSubmitOutcome.EndedDuringSubmission;
    }

    /// <summary>The C10 RunRequest for a run. The callback path is relative: the cloudrunner prepends its <c>CALLBACK_BASE_URL</c>.</summary>
    public static RunSubmission Submission(Run run, string source, IReadOnlyList<RunDataFile>? data = null) =>
        new(
            run.Id,
            run.Kind,
            source,
            run.ParamsJson,
            run.Seed,
            run.Steps,
            run.Dt,
            run.RecordEvery,
            RunsOptions.MaxFrames,
            run.TimeLimitSeconds,
            run.CpuMillicores,
            run.MemoryMb,
            RunFiles.OutputPath(run.Id),
            $"/runs/{run.Id:D}/callback",
            data is { Count: > 0 } ? data : null,
            run.ChangesJson);
}

public static class CloudRunnerServiceExtensions
{
    /// <summary>
    /// Asks the cloudrunner to stop a run without failing the caller, for runs this API has just ended where a run may
    /// exist that nothing would report any more. The cloudrunner answers 404 when there is nothing to stop.
    /// </summary>
    /// <returns>False when the cloudrunner could not be asked (the error is logged).</returns>
    public static async Task<bool> TryCancelRunAsync(
        this ICloudRunnerService cloudRunner, Guid runId, ILogger logger, CancellationToken cancellationToken)
    {
        try
        {
            await cloudRunner.CancelRunAsync(runId, cancellationToken);
            return true;
        }
        catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
        {
            logger.LogWarning(ex, "Could not stop run {RunId} on the cloudrunner", runId);
            return false;
        }
    }
}
