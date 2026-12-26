using Chaox.Application.Runs;
using Chaox.Application.Runs.Commands;
using Chaox.Application.Simulations;
using Chaox.Application.Sweeps;
using Chaox.Domain.Runs;
using Chaox.Domain.Sweeps;
using Chaox.Infrastructure.Database;
using Chaox.Infrastructure.Simulations;
using Chaox.Infrastructure.Usage;
using Jagveer.Platform.Runtime.Accounts;
using Jagveer.Platform.Runtime.Downloads;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;

namespace Chaox.Infrastructure.Workspaces;

/// <summary>
/// Erases what a deleted workspace holds: its simulations, also those in its Deleted list (<see cref="SimulationDeletion"/>:
/// versions, data files, thumbnails, sweeps and runs with their recordings), then its scratch sweeps (with their runs
/// and results) and its scratch runs (stopped and settled first, then deleted with their recordings), and last the
/// model-call usage its runs left (C18). Used when Accounts deletes an account (its Personal workspace) or a team.
/// </summary>
public sealed class WorkspaceContentEraser(
    ChaoxDbContext db,
    IUsageMeter meter,
    SimulationDeletion simulationDeletion,
    ISweepRepository sweepRepository,
    SweepOperations sweeps,
    IRunRepository runRepository,
    RunCanceller canceller,
    RunTransitions transitions,
    RunDeletion runDeletion,
    ILogger<WorkspaceContentEraser> logger)
{
    /// <summary>
    /// Erases the workspace's content. Throws when something can't be deleted yet (a run that can't be stopped, usage
    /// not settled, storage unavailable); what was deleted by then stays deleted, so a retry has only the rest left.
    /// Returns how many simulations it deleted.
    /// </summary>
    public async Task<int> EraseAsync(Guid workspaceId, CancellationToken cancellationToken)
    {
        var simulationIds = await db.Simulations.IgnoreQueryFilters().Where(s => s.WorkspaceId == workspaceId)
            .OrderBy(s => s.CreatedAtUtc).Select(s => s.Id).ToListAsync(cancellationToken);
        foreach (var simulationId in simulationIds)
            await simulationDeletion.EraseAsync(simulationId, cancellationToken);

        // Scratch sweeps (the simulations' went with them), each with its runs and results.
        var sweepIds = await db.Sweeps.Where(s => s.WorkspaceId == workspaceId).Select(s => s.Id).ToListAsync(cancellationToken);
        foreach (var sweepId in sweepIds)
        {
            if (await sweepRepository.GetByIdAsync(sweepId, cancellationToken) is { } sweep)
                await sweeps.DeleteAsync(sweep, cancellationToken);
        }

        // Scratch runs: stopped and settled first, as deleting a run would; one that can't be yet is left for a retry.
        var left = new List<Guid>();
        var runIds = await db.Runs.Where(r => r.WorkspaceId == workspaceId).Select(r => r.Id).ToListAsync(cancellationToken);
        foreach (var runId in runIds)
        {
            if (await runRepository.GetByIdAsync(runId, cancellationToken) is not { } run)
                continue;
            if (!run.Status.IsTerminal())
                await canceller.CancelAsync(run, cancellationToken);
            await transitions.RetrySettlementAsync(run, cancellationToken);
            if (!run.Status.IsTerminal() || run.NeedsUsageSettlement
                || await runDeletion.DeleteAsync(runId, cancellationToken) == RunDeletionResult.RecordingKept)
                left.Add(runId);
        }
        if (left.Count > 0)
            throw new InvalidOperationException(
                $"{left.Count} runs of workspace {workspaceId} couldn't be deleted yet (still stopping, usage not settled, or storage unavailable).");

        await EraseModelUsageAsync(workspaceId, cancellationToken);
        await db.Set<DownloadUsage>()
            .Where(u => db.Workspaces.Any(w => w.Id == workspaceId && w.ExternalId == u.WorkspaceId)).ExecuteDeleteAsync(cancellationToken);

        logger.LogInformation("Erased workspace {WorkspaceId}: {Simulations} simulations, {Sweeps} sweeps and {Runs} runs without a simulation",
            workspaceId, simulationIds.Count, sweepIds.Count, runIds.Count);
        return simulationIds.Count;
    }

    /// <summary>
    /// The model-call usage (<c>RunLlmUsages</c>) left once every run of the workspace is gone: rows of runs deleted
    /// before a run's usage went with it, or one whose deletion failed. Settled rows are deleted; an unsettled one
    /// (a batch's, admitted as its run went) has its reservations released first, so nothing stays held.
    /// </summary>
    private async Task EraseModelUsageAsync(Guid workspaceId, CancellationToken cancellationToken)
    {
        foreach (var unsettled in await db.RunLlmUsages.AsNoTracking()
                     .Where(u => u.WorkspaceId == workspaceId && u.SettledAtUtc == null).ToListAsync(cancellationToken))
        {
            foreach (var block in unsettled.Blocks)
                await meter.ReleaseAsync(block.ReservationId);
        }
        await db.RunLlmUsages.Where(u => u.WorkspaceId == workspaceId).ExecuteDeleteAsync(cancellationToken);
    }
}
