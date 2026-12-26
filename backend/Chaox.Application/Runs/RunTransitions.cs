using Chaox.Application.Usage;
using Chaox.Domain;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Jagveer.Platform.Contracts.Problems;
using Microsoft.Extensions.Logging;

namespace Chaox.Application.Runs;

/// <summary>What became of a change applied with <see cref="RunTransitions.ApplyAsync"/>.</summary>
public enum RunChangeResult
{
    /// <summary>The change was saved.</summary>
    Saved,

    /// <summary>The change does not apply to the run as it is now (it may have been reloaded); nothing was saved.</summary>
    NotApplicable,

    /// <summary>
    /// The run was deleted (with its simulation, or by the retention sweeper) after it was read; nothing was saved.
    /// The run object is no longer tracked and still shows the change that was tried.
    /// </summary>
    RunDeleted
}

/// <summary>What the cloudrunner reported about a run's resources when it ended, for billing it.</summary>
/// <param name="DurationSeconds">The run time by the cloudrunner's clock (<c>durationSeconds</c>, else its times).</param>
/// <param name="CpuMillicores">The CPU the run had, as reported; never billed above what it asked for.</param>
public sealed record RunUsageReport(double? DurationSeconds, int? CpuMillicores = null);

/// <summary>
/// Saves a server run's state changes without losing anyone else's. The submitter, callbacks, the status poller, a
/// quick run's wait and a person's cancel can all hold the same run at once; each reads it, decides, and saves. Runs
/// carry a row version, so a save only lands if nobody changed the run since it was read. When someone did, the run
/// is reloaded and the change is decided again against what is there now (it may no longer apply).
/// </summary>
/// <remarks>
/// Side effects follow the save that landed: callers stop or keep remote runs according to the state they actually
/// saved. The save that ends a run also fixes the usage to settle (what a charged run used, 0 otherwise); the caller
/// whose save landed then settles it with the usage meter and marks it settled, and records what the recording's
/// <c>run.json</c> says (runtime version, the settings that were used). A settlement that fails does not undo the
/// change: the run stays unsettled, and the status poller retries it (<see cref="RetrySettlementAsync"/>).
/// </remarks>
public sealed class RunTransitions(
    IRunRepository runs,
    ISimulationRepository simulations,
    RunUsageSettlement usage,
    RunManifests manifests,
    ILogger<RunTransitions> logger,
    Sweeps.SweepSignals? sweepSignals = null,
    IRunInputRelease? inputs = null)
{
    /// <summary>
    /// How often a change is decided again after losing a race. Statuses only move forward through two non-terminal
    /// states, so more conflicts than this mean something is wrong; the last one is thrown.
    /// </summary>
    public const int MaxAttempts = 5;

    /// <summary>Applies <paramref name="change"/> like <see cref="ApplyAsync"/>.</summary>
    /// <returns>True when this call's change was saved.</returns>
    public async Task<bool> TryApplyAsync(
        Run run, Func<Run, bool> change, CancellationToken cancellationToken, RunUsageReport? usageReport = null) =>
        await ApplyAsync(run, change, cancellationToken, usageReport) == RunChangeResult.Saved;

    /// <summary>
    /// Applies <paramref name="change"/> to <paramref name="run"/> and saves it. <paramref name="change"/> returns false
    /// when it does not apply to the run as it is; nothing is saved then. If another writer saved the run first, the
    /// run is reloaded and <paramref name="change"/> runs again on its current state. If the run was deleted
    /// meanwhile, nothing is saved and the result says so.
    /// </summary>
    /// <param name="usageReport">What the cloudrunner reported, when <paramref name="change"/> may end the run.</param>
    public async Task<RunChangeResult> ApplyAsync(
        Run run, Func<Run, bool> change, CancellationToken cancellationToken, RunUsageReport? usageReport = null)
    {
        for (var attempt = 1; ; attempt++)
        {
            var previous = run.Status;
            if (!change(run))
            {
                return RunChangeResult.NotApplicable;
            }

            if (run.Status.IsTerminal() && !previous.IsTerminal())
            {
                // In the same save as the end: retries settle exactly this. A charged end (Run.IsChargedEnd) is billed
                // its CPU for at least one second and at most its time limit (which its workspace's max_run_minutes
                // allowed); one whose run time is unknown (it never started and reported none) is charged nothing.
                if (run.IsChargedEnd && ActualDuration(run, usageReport?.DurationSeconds) is { } duration)
                {
                    var millicores = BilledMillicores(run, usageReport?.CpuMillicores);
                    var seconds = RunUsage.BilledSeconds(duration, run.TimeLimitSeconds);
                    run.FixUsage(RunUsage.CpuSeconds(millicores, seconds), millicores, seconds);
                }
                else
                {
                    run.FixUsage(0);
                }
            }

            try
            {
                await runs.SaveChangesAsync(cancellationToken);
            }
            catch (ConcurrencyConflictException) when (!runs.IsSaved(run))
            {
                logger.LogWarning("Run {RunId} was deleted while it was being saved", run.Id);
                return RunChangeResult.RunDeleted;
            }
            catch (ConcurrencyConflictException) when (attempt < MaxAttempts)
            {
                logger.LogInformation("Run {RunId} changed while it was being saved (now {Status}); deciding again", run.Id, run.Status);
                continue;
            }

            if (run.Status.IsTerminal() && !previous.IsTerminal())
            {
                await RunEndedAsync(run, cancellationToken);
            }
            return RunChangeResult.Saved;
        }
    }

    /// <summary>
    /// Runs once per run, for the caller whose save ended it: settles the run's usage and marks it settled, then
    /// records what its <c>run.json</c> says. The status change is saved already, so failures here are logged, not
    /// thrown: the caller's change stands and the poller retries the settlement.
    /// </summary>
    private async Task RunEndedAsync(Run run, CancellationToken cancellationToken)
    {
        // A sweep's run ended: its scheduler may start the next one now (C15).
        if (run.SweepId is not null)
            sweepSignals?.Wake();

        try
        {
            await SettleAsync(run, cancellationToken);
        }
        catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
        {
            logger.LogWarning(ex, "The usage of run {RunId} could not be settled; the status poller will retry", run.Id);
        }

        try
        {
            await RecordRecordingAsync(run, cancellationToken);
        }
        catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
        {
            logger.LogWarning(ex, "Couldn't read the recording of run {RunId}", run.Id);
        }
        if (run.InputHashes.Length != 0 && inputs is not null)
            await inputs.ReleaseAsync(run.Id, cancellationToken);
    }

    /// <summary>
    /// Records what the ended run takes in storage, and from its <c>run.json</c> its runtime version (and the parameter values, steps, dt and
    /// frame spacing the simulation chose when the run left them out). When the run executed its version's current code, the
    /// version's runtime version follows.
    /// </summary>
    private async Task RecordRecordingAsync(Run run, CancellationToken cancellationToken)
    {
        var bytes = await manifests.SizeAsync(run, cancellationToken);
        await ApplyAsync(run, r => r.RecordSize(bytes), cancellationToken);

        if (!run.Status.HasRecording() || run.OutputUri is null)
            return;
        var manifest = await manifests.ReadAsync(run, cancellationToken);
        if (manifest is null)
            return;

        await ApplyAsync(run, r => r.RecordManifest(
            manifest.RuntimeVersion, RunJson.WithRecordedParams(r.ParamsJson, manifest.Params), manifest.Steps, manifest.Dt, manifest.RecordEvery),
            cancellationToken);

        // Only when the version still has the code that ran.
        if (manifest.RuntimeVersion is { } runtimeVersion && run.SimulationVersionId is { } versionId &&
            run.SimulationId is { } simulationId &&
            await simulations.GetByIdAsync(simulationId, cancellationToken) is { } simulation &&
            simulation.Versions.FirstOrDefault(v => v.Id == versionId) is { } version)
        {
            await simulations.LoadCodeAsync(version, cancellationToken);
            if (RunCode.Sha256(version.SourceCode) != run.CodeSha256)
                return;
            version.RecordRuntimeResult(null, runtimeVersion);
            await simulations.SaveChangesAsync(cancellationToken);
        }
    }

    /// <summary>
    /// Settles an ended run whose usage is still unsettled: the writer that ended it failed to, or stopped first. Safe
    /// to repeat and to race the original writer (the settlement is idempotent). Throws on failure; the caller retries
    /// later.
    /// </summary>
    public async Task RetrySettlementAsync(Run run, CancellationToken cancellationToken)
    {
        if (!run.NeedsUsageSettlement)
            return;
        if (run.UsageQuantity is null)
        {
            // Ended without a fixed quantity (it can't happen through this class); nothing to report.
            await ApplyAsync(run, r => r.MarkUsageSettled(), cancellationToken);
            return;
        }
        await SettleAsync(run, cancellationToken);
    }

    /// <summary>
    /// Keeps an active run's usage reservation, so that it doesn't run out before the run ends. When Accounts can't keep it
    /// longer, the run goes on and nobody asks again: its usage is charged all the same when it ends.
    /// </summary>
    /// <exception cref="UsageUnavailableException">Accounts can't be reached: the next poll tries again.</exception>
    public async Task ExtendReservationAsync(Run run, CancellationToken cancellationToken)
    {
        if (run.Status.IsTerminal() || run.UsageReservationId is not { } hold)
            return;
        var kept = await usage.ExtendAsync(hold, cancellationToken);
        await ApplyAsync(run, r => kept ? r.MarkReservationExtended() : r.MarkReservationExtendRefused(), cancellationToken);
    }

    private async Task SettleAsync(Run run, CancellationToken cancellationToken)
    {
        if (!await usage.SettleAsync(run, cancellationToken))
        {
            logger.LogWarning("The usage of run {RunId} is not settled yet; the status poller will retry", run.Id);
            return;
        }

        var marked = await ApplyAsync(run, r => r.MarkUsageSettled(), cancellationToken);
        if (marked == RunChangeResult.RunDeleted)
            logger.LogInformation("Run {RunId} was deleted after its usage was settled", run.Id);
    }

    /// <summary>
    /// The run time the cloudrunner reported, or else, from a cloudrunner that reports none, the time between
    /// <see cref="Run.StartedAtUtc"/> and <see cref="Run.CompletedAtUtc"/> as the API saw them; null when neither is
    /// known.
    /// </summary>
    public static double? ActualDuration(Run run, double? reportedSeconds) =>
        reportedSeconds is { } reported
            ? Math.Max(0, reported)
            : run.DurationSeconds is { } recorded
                ? recorded
                : run.StartedAtUtc.HasValue && run.CompletedAtUtc.HasValue
                    ? Math.Max(0, (run.CompletedAtUtc.Value - run.StartedAtUtc.Value).TotalSeconds)
                    : null;

    /// <summary>The CPU a run is billed for: what was reported, never more than it asked for.</summary>
    public static int BilledMillicores(Run run, int? reportedMillicores) =>
        reportedMillicores is > 0 ? Math.Min(reportedMillicores.Value, run.CpuMillicores) : run.CpuMillicores;
}
