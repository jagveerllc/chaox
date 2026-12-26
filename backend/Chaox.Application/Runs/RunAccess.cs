using Chaox.Application.Authorization;
using Chaox.Application.Storage;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Usage;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Contracts.Problems;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Application.Runs;

/// <summary>
/// Workspace members read all their runs. For everyone else only explicit server runs of immutable
/// published inputs on a currently public model qualify. A saved version ID alone is not an attestation:
/// an earlier run may have used different draft code or data, or uploaded an arbitrary recording. A
/// <see cref="SecretLink"/> opens its own run, or the runs of its sweep.
/// </summary>
public static class RunAccess
{
    /// <summary>Whether a caller who isn't a member may read <paramref name="run"/> of <paramref name="simulation"/>.</summary>
    private static async Task<bool> IsOpenToAsync(
        IAccessControlService access, Guid? userId, Run run, Simulation simulation, CancellationToken cancellationToken) =>
        run.PublicationVerified && run.IsServerRun && run.SweepId is null &&
        simulation.Versions.Any(v => v.IsPublished && v.Id == run.SimulationVersionId) &&
        await ContentAccess.IsOpenToAsync(access, userId, simulation, cancellationToken);

    /// <returns>The run, and its simulation (null for a scratch run).</returns>
    public static async Task<(Run Run, Simulation? Simulation)> RequireReadableAsync(
        IRunRepository runs,
        ISimulationRepository simulations,
        IAccessControlService access,
        Guid? userId,
        Guid runId,
        CancellationToken cancellationToken)
    {
        var run = await runs.GetByIdAsync(runId, cancellationToken) ?? throw new RuleException(404, "Run not found.");
        var simulation = await ContentAccess.RequireWorkAsync(simulations, access, userId, run.WorkspaceId, run.SimulationId, "Run", async of =>
            await IsOpenToAsync(access, userId, run, of, cancellationToken) ||
            await access.GetSecretLinkAsync(userId, cancellationToken) is { } link && link.OpensRun(run), cancellationToken);
        return (run, simulation);
    }

    /// <returns>The run, and the caller's membership of its workspace (an Editor's).</returns>
    public static async Task<(Run Run, WorkspaceMembership Membership)> RequireEditableAsync(
        IRunRepository runs,
        ISimulationRepository simulations,
        IAccessControlService access,
        Guid userId,
        Guid runId,
        CancellationToken cancellationToken)
    {
        var run = await runs.GetByIdAsync(runId, cancellationToken) ?? throw new RuleException(404, "Run not found.");
        return (run, await ContentAccess.RequireEditableWorkAsync(
            simulations, access, userId, run.WorkspaceId, run.SimulationId, "Run", cancellationToken));
    }
}

/// <summary>Deletes runs: their recordings in object storage, then their records, then their model usage (C18).</summary>
public sealed class RunDeletion(
    IRunRepository runs,
    IRunLlmUsageRepository llmUsages,
    IObjectStorage storage,
    IOptions<StorageOptions> storageOptions,
    ILogger<RunDeletion> logger,
    IRunInputRelease? inputs = null)
{
    /// <summary>Deletes everything under <c>runs/{id}/</c>.</summary>
    /// <returns>False when the objects could not be deleted (the error is logged).</returns>
    public async Task<bool> DeleteObjectsAsync(Guid runId, CancellationToken cancellationToken)
    {
        var options = storageOptions.Value;
        if (!options.IsConfigured)
            return true;
        try
        {
            var deleted = await storage.DeletePrefixAsync(options.UriFor(RunFiles.OutputPath(runId) + "/"), cancellationToken);
            logger.LogDebug("Deleted {Count} objects of run {RunId}", deleted, runId);
            return true;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogWarning(ex, "Couldn't delete the recording of run {RunId}", runId);
            return false;
        }
    }

    /// <summary>
    /// Deletes an ended run: its recording, then its record, then its model calls' usage (settled with the run). A
    /// recording that can't be deleted keeps the record too, so nothing is left that no one could delete, and a later
    /// attempt (a retry, the retention sweeper's next pass) finds it again.
    /// </summary>
    /// <remarks>
    /// The usage goes after the record: until then it is the closed row that refuses a batch checked against the run
    /// while it was active, and a batch that adds a usage after that finds the run gone and refuses itself
    /// (<see cref="Llm.RunLlmMetering.AdmitAsync"/>). A usage that can't be deleted now is logged and left to the
    /// erasure of its workspace.
    /// </remarks>
    public async Task<RunDeletionResult> DeleteAsync(Guid runId, CancellationToken cancellationToken)
    {
        if (inputs is not null && !await inputs.ReleaseAsync(runId, cancellationToken))
            return RunDeletionResult.RecordingKept;
        if (!await DeleteObjectsAsync(runId, cancellationToken))
            return RunDeletionResult.RecordingKept;
        var deleted = await runs.DeleteAsync(runId, cancellationToken);
        try
        {
            await llmUsages.DeleteSettledAsync(runId, cancellationToken);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogWarning(ex, "Run {RunId} is deleted, but not the usage of its model calls yet", runId);
        }
        return deleted ? RunDeletionResult.Deleted : RunDeletionResult.AlreadyGone;
    }
}

public enum RunDeletionResult
{
    /// <summary>The recording and the record are gone.</summary>
    Deleted,

    /// <summary>The record was gone already (deleted concurrently).</summary>
    AlreadyGone,

    /// <summary>The recording couldn't be deleted, so the run was kept.</summary>
    RecordingKept
}
