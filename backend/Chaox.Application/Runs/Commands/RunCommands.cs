using Chaox.Application.Authorization;
using Chaox.Application.Common;
using Chaox.Application.Runs.Services;
using Chaox.Application.Simulations;
using Chaox.Domain;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Jagveer.Platform.Contracts.Problems;
using MediatR;
using Microsoft.Extensions.Logging;

namespace Chaox.Application.Runs.Commands;

/// <summary>
/// Cancels a server run (a member who can edit its simulation's workspace). Returns the run as it is after. Whoever cancels it
/// gets no email about its end.
/// </summary>
public sealed record CancelRunCommand(Guid UserId, Guid RunId) : IRequest<Run>;

/// <summary>
/// Cancels a run so that, whichever way it races the submitter, the poller or a callback, a Canceled run has nothing
/// left running:
/// <list type="bullet">
/// <item>Queued and not submitted yet: marked Canceled; the submitter then fails to mark it submitted and stops what it
/// created. The cloudrunner is asked to stop it too, in case the submitter stopped first.</item>
/// <item>Submitted (Queued or Running): the cloudrunner is asked how the run is first (a run that started is charged for
/// the time it ran, and one that ended meanwhile keeps its end), then it stops it, then it is saved as Canceled; if
/// stopping fails nothing changes and the cancel throws <see cref="RunNotStoppedException"/> (503, retryable). The stop
/// answers the run's final status too, which is applied the same way, so a start counts even when the question before
/// went unanswered (its callback lost as well).</item>
/// </list>
/// A run that ended meanwhile is left as it ended. A run deleted while it is being cancelled is gone.
/// </summary>
public sealed class CancelRunCommandHandler(
    IRunRepository runs,
    ISimulationRepository simulations,
    IAccessControlService access,
    RunCanceller canceller,
    IEndNoticeRepository notices
) : IRequestHandler<CancelRunCommand, Run>
{
    public async Task<Run> Handle(CancelRunCommand request, CancellationToken cancellationToken)
    {
        var (run, _) = await RunAccess.RequireEditableAsync(runs, simulations, access, request.UserId, request.RunId, cancellationToken);
        await canceller.CancelAsync(run, cancellationToken);
        await notices.RemoveAsync(request.UserId, run.Id, null, cancellationToken);
        return run;
    }
}

/// <summary>The cancel itself, shared with deleting a simulation (which cancels its active runs first).</summary>
public sealed class RunCanceller(
    ICloudRunnerService cloudRunner,
    RunTransitions transitions,
    RunReconciler reconciler,
    ILogger<RunCanceller> logger)
{
    public async Task CancelAsync(Run run, CancellationToken cancellationToken)
    {
        // Each pass decides from the run as it is; a pass whose save loses a race reloads it and the next pass decides
        // again. Statuses only move forward, so this ends within a few passes.
        for (var attempt = 1; ; attempt++)
        {
            if (run.Status.IsTerminal())
                return;

            if (attempt == 1 && run.SubmittedAtUtc is not null)
            {
                await LearnStatusAsync(run, cancellationToken);
                if (run.Status.IsTerminal())
                    return;
            }

            var seen = run.Status;
            var submitted = run.SubmittedAtUtc is not null;
            RunStatusReport? stopped = null;
            if (submitted)
            {
                try
                {
                    stopped = await cloudRunner.CancelRunAsync(run.Id, cancellationToken);
                }
                catch (ServerRunsDisabledException)
                {
                    // Server runs were turned off with this run in flight: no cloudrunner is left to stop, report or
                    // finish it, so it is simply cancelled.
                    logger.LogWarning("Run {RunId} is cancelled without stopping it: server runs are disabled", run.Id);
                }
                catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
                {
                    logger.LogWarning(ex, "Run {RunId} could not be stopped; it stays {Status}", run.Id, run.Status);
                    throw new RunNotStoppedException(run.Id, ex);
                }
            }

            // The cloudrunner's own account of the stop (BILL F4): a run that ended before the stop reached it keeps that
            // end; a cancel carries when the run started and how long it ran, by the cloudrunner's clock.
            var reported = stopped is { } answer && RunStatusExtensions.TryParseWire(answer.Status, out var status) && status.IsTerminal()
                ? status
                : (RunStatus?)null;
            if (reported is { } end && end != RunStatus.Canceled)
            {
                await reconciler.ApplyAsync(run, stopped!, cancellationToken);
                if (run.Status.IsTerminal())
                    return;
            }
            var cancelled = reported == RunStatus.Canceled
                ? await transitions.ApplyAsync(
                    run, r => r.Status == seen && (r.SubmittedAtUtc is not null) == submitted && r.End(new RunEndReport(
                        RunStatus.Canceled, stopped!.StepsCompleted, stopped.StartedAt?.ToUniversalTime(), stopped.ReportedDurationSeconds)),
                    cancellationToken, new RunUsageReport(stopped!.ReportedDurationSeconds, stopped.CpuMillicores))
                : await transitions.ApplyAsync(
                    run, r => r.Status == seen && (r.SubmittedAtUtc is not null) == submitted && r.MarkCanceled(), cancellationToken);
            if (cancelled == RunChangeResult.RunDeleted)
            {
                logger.LogInformation("Run {RunId} was deleted while it was being cancelled", run.Id);
                return;
            }

            if (cancelled == RunChangeResult.Saved)
            {
                logger.LogInformation("Run {RunId} cancelled (was {Status})", run.Id, seen);
                if (!submitted)
                {
                    // A submitter that is still working stops its run when it can't mark it submitted. This covers one
                    // that stopped after the cloudrunner took the run, before recording it.
                    await cloudRunner.TryCancelRunAsync(run.Id, logger, cancellationToken);
                }
                return;
            }

            if (attempt >= RunTransitions.MaxAttempts)
                throw new ConcurrencyConflictException($"Run {run.Id} kept changing while it was being cancelled.");
            logger.LogInformation("Run {RunId} moved from {Seen} to {Status} while being cancelled; trying again", run.Id, seen, run.Status);
        }
    }

    /// <summary>
    /// Asks the cloudrunner how a submitted run is and applies the answer like a callback: whether it started (and
    /// when), or that it ended meanwhile. Best effort: without an answer the cancel goes on with what the API knows.
    /// </summary>
    private async Task LearnStatusAsync(Run run, CancellationToken cancellationToken)
    {
        try
        {
            if (await cloudRunner.GetRunStatusAsync(run.Id, cancellationToken) is { } report)
                await reconciler.ApplyAsync(run, report, cancellationToken);
        }
        catch (Exception ex) when (!cancellationToken.IsCancellationRequested && ex is not ConcurrencyConflictException)
        {
            logger.LogInformation("Couldn't ask the cloudrunner about run {RunId} before cancelling it: {Reason}", run.Id, ex.Message);
        }
    }
}

/// <summary>
/// A status report the cloudrunner posted to <c>/api/runs/{id}/callback</c> (signed; the endpoint checked the
/// signature and that the body names this run).
/// </summary>
public sealed record RunCallbackCommand(RunStatusReport Report) : IRequest<RunReportOutcome>;

public sealed class RunCallbackCommandHandler(
    IRunRepository runs,
    RunReconciler reconciler,
    RunSignals signals,
    ILogger<RunCallbackCommandHandler> logger
) : IRequestHandler<RunCallbackCommand, RunReportOutcome>
{
    public async Task<RunReportOutcome> Handle(RunCallbackCommand request, CancellationToken cancellationToken)
    {
        var run = await runs.GetByIdAsync(request.Report.RunId, cancellationToken)
                  ?? throw new RuleException(404, "Run not found.");
        if (!run.IsServerRun)
            throw new RuleException(404, "Run not found.");

        var outcome = await reconciler.ApplyAsync(run, request.Report, cancellationToken);
        logger.LogInformation("Run {RunId} callback ({Reported}): {Outcome}, now {Status}",
            run.Id, request.Report.Status, outcome, run.Status);
        if (outcome == RunReportOutcome.Applied)
            signals.Notify(run.Id);
        return outcome;
    }
}

/// <summary>
/// Deletes an ended run and its recording (a member who can edit its simulation's workspace). A run that hasn't ended
/// is refused (409 <c>run-not-ended</c>); one whose usage isn't settled yet too (503 <c>RunUsageNotSettled</c>), and one
/// whose recording can't be deleted from storage is kept (503 <c>RecordingNotDeleted</c>).
/// </summary>
public sealed record DeleteRunCommand(Guid UserId, Guid RunId) : IRequest;

public sealed class DeleteRunCommandHandler(
    IRunRepository runs,
    ISimulationRepository simulations,
    IAccessControlService access,
    RunTransitions transitions,
    RunDeletion deletion
) : IRequestHandler<DeleteRunCommand>
{
    public async Task Handle(DeleteRunCommand request, CancellationToken cancellationToken)
    {
        var (run, _) = await RunAccess.RequireEditableAsync(runs, simulations, access, request.UserId, request.RunId, cancellationToken);
        if (!run.Status.IsTerminal())
            throw new RunNotEndedException();

        // Its row is the durable record of usage still to be committed or released.
        await transitions.RetrySettlementAsync(run, cancellationToken);
        if (run.NeedsUsageSettlement)
            throw new RunUsageNotSettledException([run.Id]);

        if (await deletion.DeleteAsync(run.Id, cancellationToken) == RunDeletionResult.RecordingKept)
            throw new RecordingNotDeletedException([run.Id]);
    }
}
