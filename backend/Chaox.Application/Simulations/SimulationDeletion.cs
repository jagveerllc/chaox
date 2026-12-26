using System.Runtime.ExceptionServices;
using Chaox.Application.Runs;
using Chaox.Application.Runs.Commands;
using Chaox.Application.Sweeps;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Microsoft.Extensions.Logging;

namespace Chaox.Application.Simulations;

/// <summary>Wakes the worker that erases simulations early: someone deleted one for good.</summary>
public sealed class SimulationDeletionSignal : WakeSignal;

/// <summary>
/// Stops what a deleted simulation still runs, and erases a simulation with its versions, data files, thumbnail, sweeps
/// and runs (records and recordings). What can't be stopped, settled or erased now throws. What is gone by then stays gone,
/// so another attempt has only the rest left.
/// </summary>
public sealed class SimulationDeletion(
    ISimulationRepository repository,
    IRunRepository runRepository,
    RunCanceller canceller,
    RunTransitions transitions,
    RunDeletion deletion,
    SweepOperations sweeps,
    DataFiles.DataFileObjects dataObjects,
    Thumbnails.ThumbnailObjects thumbnails,
    ILogger<SimulationDeletion> logger)
{
    /// <summary>Ends its sweeps and cancels its runs. Throws after the rest when one of them can't be stopped.</summary>
    public async Task StopAsync(Guid simulationId, CancellationToken cancellationToken)
    {
        await sweeps.StopForSimulationAsync(simulationId, cancellationToken);

        Exception? failed = null;
        foreach (var listed in await runRepository.GetAllBySimulationAsync(simulationId, cancellationToken))
        {
            if (listed.Status.IsTerminal() || await runRepository.GetByIdAsync(listed.Id, cancellationToken) is not { } run)
                continue;
            try
            {
                await canceller.CancelAsync(run, cancellationToken);
            }
            catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
            {
                logger.LogWarning(ex, "Couldn't cancel run {RunId} of deleted simulation {SimulationId}", run.Id, simulationId);
                failed ??= ex;
            }
        }
        if (failed is not null)
            ExceptionDispatchInfo.Throw(failed);
    }

    public async Task EraseAsync(Guid simulationId, CancellationToken cancellationToken)
    {
        await StopAsync(simulationId, cancellationToken);

        var runs = await runRepository.GetAllBySimulationAsync(simulationId, cancellationToken);
        foreach (var listed in runs)
        {
            // Its row is the durable record of usage that Accounts hasn't been told about.
            if (listed.NeedsUsageSettlement && await runRepository.GetByIdAsync(listed.Id, cancellationToken) is { } run)
            {
                await transitions.RetrySettlementAsync(run, cancellationToken);
                if (run.NeedsUsageSettlement)
                    throw new RunUsageNotSettledException([run.Id]);
            }
            if (await deletion.DeleteAsync(listed.Id, cancellationToken) == RunDeletionResult.RecordingKept)
                throw new RecordingNotDeletedException([listed.Id]);
        }
        await sweeps.DeleteForSimulationAsync(simulationId, cancellationToken);

        // Under the data lock, so no upload lands after its files went.
        await repository.ExecuteDataLockedAsync(simulationId, async fresh =>
        {
            await repository.EraseAsync(fresh, async () =>
            {
                await dataObjects.DeleteAllAsync(fresh.Id, cancellationToken);
                await thumbnails.DeleteAllAsync(fresh.Id, cancellationToken);
            }, cancellationToken);
            return true;
        }, cancellationToken, evenDeleted: true);

        logger.LogInformation("Erased simulation {SimulationId} and {Runs} runs", simulationId, runs.Count);
    }
}
