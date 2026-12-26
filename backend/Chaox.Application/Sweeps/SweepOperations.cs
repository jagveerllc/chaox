using Chaox.Application.Common;
using Chaox.Application.DataFiles;
using Chaox.Application.Runs;
using Chaox.Application.Runs.Commands;
using Chaox.Application.Simulations;
using Chaox.Application.Storage;
using Chaox.Domain;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Sweeps;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Application.Sweeps;

/// <summary>
/// The sweep's results couldn't be deleted from object storage, so the sweep was kept (its runs deleted by then stay
/// deleted); the delete can be retried. 503 <see cref="RecordingNotDeletedException.ProblemCode"/>.
/// </summary>
public sealed class SweepResultsNotDeletedException() : TemporarilyUnavailableException(
    RecordingNotDeletedException.ProblemCode,
    "Not deleted",
    "The sweep's results couldn't be deleted from storage right now, so the sweep was kept. Try again in a moment.");

/// <summary>
/// Changes, cancels and deletes sweeps, for a person's request, the scheduler, the retention sweeper and the deletion of
/// a simulation alike. Sweeps carry a row version, so a change that loses a race is decided again on the sweep as it is
/// now (<see cref="ApplyAsync"/>), as runs' changes are (<see cref="RunTransitions"/>).
/// </summary>
public sealed class SweepOperations(
    ISweepRepository sweeps,
    ISimulationRepository simulations,
    DataFileObjects dataObjects,
    IRunRepository runs,
    RunCanceller canceller,
    RunTransitions transitions,
    RunDeletion deletion,
    IObjectStorage storage,
    IOptions<StorageOptions> storageOptions,
    SweepSignals signals,
    SweepDeletionSignal deletions,
    ILogger<SweepOperations> logger)
{
    private const int MaxAttempts = 5;

    /// <summary>The prefix of a sweep's objects: <c>sweeps/{id}/</c>.</summary>
    public static string ObjectPrefix(Guid sweepId) => $"sweeps/{sweepId:D}/";

    /// <summary>
    /// Applies <paramref name="change"/> and saves. False, saving nothing, when it doesn't apply to the sweep as it is now
    /// or the sweep was deleted meanwhile.
    /// </summary>
    public async Task<bool> ApplyAsync(Sweep sweep, Func<Sweep, bool> change, CancellationToken cancellationToken)
    {
        for (var attempt = 1; ; attempt++)
        {
            if (!change(sweep))
                return false;
            try
            {
                await sweeps.SaveChangesAsync(cancellationToken);
                return true;
            }
            catch (ConcurrencyConflictException) when (attempt < MaxAttempts)
            {
                // Reloaded by the save; a sweep that is gone can't be reloaded.
                if (!await sweeps.ReloadAsync(sweep, cancellationToken))
                    return false;
            }
        }
    }

    /// <summary>
    /// Cancels a sweep: no more runs start, and the runs going are cancelled. A sweep that ended already (completed, or
    /// partial with runs still finishing) keeps its status; its runs still going are cancelled. A run that can't be
    /// stopped throws <see cref="RunNotStoppedException"/> (503, retryable); the sweep stays cancelled.
    /// </summary>
    public async Task CancelAsync(Sweep sweep, CancellationToken cancellationToken)
    {
        if (await ApplyAsync(sweep, s => s.End(SweepStatus.Canceled), cancellationToken))
            logger.LogInformation("Sweep {SweepId} cancelled", sweep.Id);
        try
        {
            await CancelRunsAsync(sweep.Id, cancellationToken);
        }
        finally
        {
            signals.Wake(); // the scheduler records the cancelled runs
        }
    }

    private async Task CancelRunsAsync(Guid sweepId, CancellationToken cancellationToken)
    {
        RunNotStoppedException? first = null;
        foreach (var child in await sweeps.GetChildrenAsync(sweepId, cancellationToken))
        {
            if (child.Status.IsTerminal() || await runs.GetByIdAsync(child.RunId, cancellationToken) is not { } run)
                continue;
            try
            {
                await canceller.CancelAsync(run, cancellationToken);
            }
            catch (RunNotStoppedException ex)
            {
                logger.LogWarning("Run {RunId} of sweep {SweepId} couldn't be stopped", run.Id, sweepId);
                first ??= ex;
            }
        }
        if (first is not null)
            throw first;
    }

    /// <summary>
    /// Deletes a sweep for a person: it is gone for everyone now, and the retention sweeper erases it with its runs and
    /// results (<see cref="DeleteAsync"/>) at once, trying again while something of it can't be erased.
    /// </summary>
    public async Task DeleteSoonAsync(Sweep sweep, CancellationToken cancellationToken)
    {
        await ApplyAsync(sweep, s =>
        {
            s.Delete();
            return true;
        }, cancellationToken);
        logger.LogInformation("Sweep {SweepId} deleted; erasing it", sweep.Id);
        deletions.Wake();
    }

    /// <summary>
    /// Erases a sweep with its runs (records and recordings) and its results. Its runs are cancelled first; a run that
    /// can't be stopped (503 <c>RunNotStopped</c>) or whose usage isn't settled yet (503 <c>RunUsageNotSettled</c>)
    /// refuses the delete before anything is deleted, and a recording that can't be deleted keeps that run and the sweep
    /// (503 <c>RecordingNotDeleted</c>). Every refusal can be retried.
    /// </summary>
    public async Task DeleteAsync(Sweep sweep, CancellationToken cancellationToken)
    {
        var sweepId = sweep.Id;
        await CancelAsync(sweep, cancellationToken);
        await SettleAsync(sweepId, cancellationToken);

        var kept = new List<Guid>();
        foreach (var child in await sweeps.GetChildrenAsync(sweepId, cancellationToken))
        {
            if (await deletion.DeleteAsync(child.RunId, cancellationToken) == RunDeletionResult.RecordingKept)
                kept.Add(child.RunId);
        }
        if (kept.Count > 0)
            throw new RecordingNotDeletedException(kept);
        if (!await DeleteObjectsAsync(sweepId, cancellationToken))
            throw new SweepResultsNotDeletedException();
        await DeleteRecordAsync(sweep, cancellationToken);
        await DeleteLateObjectsAsync(sweepId, cancellationToken);
        logger.LogInformation("Deleted sweep {SweepId}", sweepId);

        // A run the scheduler was starting while the sweep was deleted: it stops and deletes it itself once it sees the
        // sweep gone, so this is only for one it finished starting just now.
        await DeleteStrayRunsAsync(sweepId, cancellationToken);
    }

    private async Task DeleteRecordAsync(Sweep sweep, CancellationToken cancellationToken)
    {
        if (sweep.SimulationId is not { } simulationId || sweep.DataFiles.Count == 0)
        {
            await sweeps.DeleteAsync(sweep.Id, cancellationToken);
            return;
        }

        // Release references only after successful deletion of recordings and results. Serialize with edits,
        // other sweeps and simulation deletion until storage cleanup completes, even if the caller disconnects.
        var hashes = sweep.DataFiles.Select(f => f.Sha256).Distinct().ToList();
        await simulations.ExecuteDataLockedAsync(simulationId, async fresh =>
        {
            // Re-read after acquiring the lock. A concurrent delete may have finished already.
            if (await sweeps.GetByIdAsync(sweep.Id, cancellationToken) is null)
                return false;
            await dataObjects.ReleaseSweepAsync(fresh, sweep.Id, hashes, cancellationToken);
            return await sweeps.DeleteAsync(sweep.Id, CancellationToken.None);
        }, cancellationToken, evenDeleted: true);
    }

    /// <summary>
    /// Stops a simulation's sweeps before the simulation is deleted (its runs are cancelled and deleted with the
    /// simulation's).
    /// </summary>
    public async Task StopForSimulationAsync(Guid simulationId, CancellationToken cancellationToken)
    {
        foreach (var listed in await sweeps.GetAllBySimulationAsync(simulationId, cancellationToken))
        {
            if (listed.Status.IsTerminal() || await sweeps.GetByIdAsync(listed.Id, cancellationToken) is not { } sweep)
                continue;
            await ApplyAsync(sweep, s => s.End(SweepStatus.Canceled), cancellationToken);
        }
    }

    /// <summary>Deletes a simulation's sweeps (results and records), after its runs' recordings are deleted.</summary>
    public async Task DeleteForSimulationAsync(Guid simulationId, CancellationToken cancellationToken)
    {
        var failed = false;
        foreach (var sweep in await sweeps.GetAllBySimulationAsync(simulationId, cancellationToken))
        {
            if (await DeleteObjectsAsync(sweep.Id, cancellationToken))
            {
                await sweeps.DeleteAsync(sweep.Id, cancellationToken);
                await DeleteLateObjectsAsync(sweep.Id, cancellationToken);
            }
            else
            {
                failed = true;
            }
        }
        if (failed)
            throw new SweepResultsNotDeletedException();
    }

    /// <summary>
    /// Deletes the sweep's objects once more after its record: results the scheduler wrote while the record was being
    /// deleted (after the first pass over <c>sweeps/{id}/</c>, before the record went) would be left otherwise. Results it
    /// writes after the record went it deletes itself. Best effort: a failure is logged.
    /// </summary>
    private async Task DeleteLateObjectsAsync(Guid sweepId, CancellationToken cancellationToken)
    {
        if (!await DeleteObjectsAsync(sweepId, cancellationToken))
            logger.LogWarning("Sweep {SweepId} is deleted; results written while it was being deleted may be left in storage", sweepId);
    }

    /// <summary>Deletes everything under <c>sweeps/{id}/</c>. False when storage couldn't (logged).</summary>
    public async Task<bool> DeleteObjectsAsync(Guid sweepId, CancellationToken cancellationToken)
    {
        var options = storageOptions.Value;
        if (!options.IsConfigured)
            return true;
        try
        {
            await storage.DeletePrefixAsync(options.UriFor(ObjectPrefix(sweepId)), cancellationToken);
            return true;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogWarning(ex, "Couldn't delete the results of sweep {SweepId}", sweepId);
            return false;
        }
    }

    /// <summary>
    /// Stops a run that belongs to a sweep that ended or was deleted while the run was being started, and deletes it when
    /// the sweep is gone (best effort: it is logged, and the run is an ordinary run otherwise).
    /// </summary>
    public async Task StopStrayRunAsync(Run run, bool sweepDeleted, CancellationToken cancellationToken)
    {
        try
        {
            await canceller.CancelAsync(run, cancellationToken);
            if (!sweepDeleted)
                return;
            await transitions.RetrySettlementAsync(run, cancellationToken);
            if (!run.NeedsUsageSettlement)
                await deletion.DeleteAsync(run.Id, cancellationToken);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogWarning(ex, "Couldn't stop run {RunId} of ended sweep {SweepId}", run.Id, run.SweepId);
        }
    }

    private async Task SettleAsync(Guid sweepId, CancellationToken cancellationToken)
    {
        var unsettled = new List<Guid>();
        foreach (var child in await sweeps.GetChildrenAsync(sweepId, cancellationToken))
        {
            if (await runs.GetByIdAsync(child.RunId, cancellationToken) is not { } run || !run.NeedsUsageSettlement)
                continue;
            await transitions.RetrySettlementAsync(run, cancellationToken);
            if (run.NeedsUsageSettlement)
                unsettled.Add(run.Id);
        }
        if (unsettled.Count > 0)
            throw new RunUsageNotSettledException(unsettled);
    }

    private async Task DeleteStrayRunsAsync(Guid sweepId, CancellationToken cancellationToken)
    {
        foreach (var child in await sweeps.GetChildrenAsync(sweepId, cancellationToken))
        {
            if (await runs.GetByIdAsync(child.RunId, cancellationToken) is { } run)
                await StopStrayRunAsync(run, sweepDeleted: true, cancellationToken);
        }
    }
}
